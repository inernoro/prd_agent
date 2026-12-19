#!/usr/bin/env python3
"""CDS Design AcceptanceTask <-> create-visual-test-to-kb bridge helpers."""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
import subprocess
import sys
import tempfile
from collections import Counter
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlparse

SCALE = 1_000_000
MAX_MARKS = 32
HEX_COMMIT_RE = re.compile(r"^[0-9a-f]{7,64}$")
FORBIDDEN_LOCAL_HOSTS = ("localhost",)
EVIDENCE_ALLOWED_KEYS = frozenset(
    {"kind", "url", "assertionId", "commit", "caption", "text", "value", "marks"}
)


class DesignAcceptanceError(RuntimeError):
    """Structured error raised during design task resolution, validation, or backfill."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def resolve_cds_cli_path(explicit_path: str = "") -> Path:
    """Resolve cdscli.py relative to the repository/skill tree without hardcoded checkout paths."""
    here = Path(__file__).resolve()
    candidates = [
        explicit_path,
        os.environ.get("CDS_CLI_PATH", ""),
        str(here.parents[2] / "cds" / "cli" / "cdscli.py"),
        str(here.parents[4] / ".agents" / "skills" / "cds" / "cli" / "cdscli.py"),
        str(Path.cwd() / ".claude" / "skills" / "cds" / "cli" / "cdscli.py"),
    ]
    for raw in candidates:
        if not raw:
            continue
        p = Path(raw)
        if p.is_file():
            return p
    raise DesignAcceptanceError(
        "cdscli_not_found",
        "无法定位 cdscli.py，请通过 --cds-cli 或 CDS_CLI_PATH 指定路径。",
    )


def run_cds_cli_json(
    args: list[str],
    *,
    cds_cli: str = "",
    cwd: str | None = None,
    env: dict[str, str] | None = None,
) -> Any:
    """Run cdscli.py and parse its JSON response ({ ok, data, error })."""
    cli_path = resolve_cds_cli_path(cds_cli)
    cmd = [sys.executable, str(cli_path), *args]
    proc = subprocess.run(
        cmd,
        cwd=cwd,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    stdout = (proc.stdout or "").strip()
    stderr = (proc.stderr or "").strip()
    parsed: Any = None
    if stdout:
        try:
            parsed = json.loads(stdout)
        except json.JSONDecodeError:
            parsed = None
    if proc.returncode != 0:
        err_msg = ""
        err_code = "cdscli_failed"
        if isinstance(parsed, dict):
            err_msg = str(parsed.get("error") or parsed.get("message") or "").strip()
            body = parsed.get("body")
            code = parsed.get("code") or (body.get("error") if isinstance(body, dict) else None)
            if isinstance(code, str) and code:
                err_code = code
        detail = err_msg or stderr or stdout or f"exit {proc.returncode}"
        raise DesignAcceptanceError(err_code, f"cdscli {' '.join(args)} 失败：{detail}")
    if not isinstance(parsed, dict):
        raise DesignAcceptanceError(
            "cdscli_invalid_json",
            f"cdscli {' '.join(args)} 未返回有效 JSON：{stdout[:200]}",
        )
    if parsed.get("ok") is False:
        raise DesignAcceptanceError(
            "cdscli_error",
            str(parsed.get("error") or f"cdscli {' '.join(args)} 返回失败"),
        )
    return parsed.get("data", parsed)


def _clamp(value: float, low: float, high: float) -> float:
    return min(high, max(low, value))


def _first_finite(mapping: dict[str, Any], keys: tuple[str, ...]) -> float | None:
    for k in keys:
        val = mapping.get(k)
        if val is None or isinstance(val, bool):
            continue
        try:
            num = float(val)
        except (TypeError, ValueError):
            continue
        if math.isfinite(num):
            return num
    return None


def normalize_mark_box(box: Any, viewport: Any) -> dict[str, float] | None:
    """Convert a pixel box (px, py, pw, ph) relative to viewport (vw, vh) into [0, 1] mark."""
    if not isinstance(viewport, dict):
        return None
    vw = _first_finite(viewport, ("width", "vw", "w"))
    vh = _first_finite(viewport, ("height", "vh", "h"))
    if vw is None or vh is None or vw <= 0 or vh <= 0:
        return None

    if isinstance(box, (list, tuple)) and len(box) >= 4:
        try:
            px, py, pw, ph = [float(box[i]) for i in range(4)]
        except (TypeError, ValueError):
            return None
        if not all(math.isfinite(v) for v in (px, py, pw, ph)):
            return None
    elif isinstance(box, dict):
        px = _first_finite(box, ("x", "left", "px"))
        py = _first_finite(box, ("y", "top", "py"))
        pw = _first_finite(box, ("w", "width", "pw"))
        ph = _first_finite(box, ("h", "height", "ph"))
        if None in (px, py, pw, ph):
            return None
        assert px is not None and py is not None and pw is not None and ph is not None
    else:
        return None

    if pw <= 0 or ph <= 0:
        return None

    cx1 = _clamp(px, 0.0, vw)
    cy1 = _clamp(py, 0.0, vh)
    cx2 = _clamp(px + pw, 0.0, vw)
    cy2 = _clamp(py + ph, 0.0, vh)
    if cx2 <= cx1 or cy2 <= cy1:
        return None

    ix1 = max(0, min(SCALE, math.floor((cx1 / vw) * SCALE)))
    iy1 = max(0, min(SCALE, math.floor((cy1 / vh) * SCALE)))
    ix2 = max(0, min(SCALE, math.ceil((cx2 / vw) * SCALE)))
    iy2 = max(0, min(SCALE, math.ceil((cy2 / vh) * SCALE)))
    iw = ix2 - ix1
    ih = iy2 - iy1
    if iw <= 0 or ih <= 0:
        return None

    x = ix1 / SCALE
    y = iy1 / SCALE
    w = iw / SCALE
    h = ih / SCALE
    while iw > 0 and x + w > 1.0:
        iw -= 1
        w = iw / SCALE
    while ih > 0 and y + h > 1.0:
        ih -= 1
        h = ih / SCALE

    if not (w > 0.0 and h > 0.0 and 0.0 <= x <= 1.0 and 0.0 <= y <= 1.0 and x + w <= 1.0 and y + h <= 1.0):
        return None
    return {"x": x, "y": y, "w": w, "h": h}


def normalize_marks(boxes: list[Any] | None, viewport: Any, max_marks: int = MAX_MARKS) -> list[dict[str, float]]:
    """Normalize and deduplicate pixel boxes relative to viewport into [0, 1] marks."""
    if not isinstance(boxes, list) or not viewport:
        return []
    out: list[dict[str, float]] = []
    seen: set[tuple[float, float, float, float]] = set()
    for box in boxes:
        mark = normalize_mark_box(box, viewport)
        if mark is None:
            continue
        key = (mark["x"], mark["y"], mark["w"], mark["h"])
        if key in seen:
            continue
        seen.add(key)
        out.append(mark)
        if len(out) >= max_marks:
            break
    return out


def validate_unit_marks(marks: Any, max_marks: int = MAX_MARKS) -> list[dict[str, float]]:
    """Validate and sanitize pre-normalized [0, 1] marks against CDS parseDesignAnswer rules."""
    if not isinstance(marks, list):
        return []
    out: list[dict[str, float]] = []
    seen: set[tuple[float, float, float, float]] = set()
    for row in marks:
        if not isinstance(row, dict):
            continue
        try:
            x = float(row["x"])
            y = float(row["y"])
            w = float(row["w"])
            h = float(row["h"])
        except (KeyError, TypeError, ValueError):
            continue
        if not all(math.isfinite(v) for v in (x, y, w, h)):
            continue
        if x < 0.0 or y < 0.0 or w <= 0.0 or h <= 0.0:
            continue
        if x + w > 1.0 or y + h > 1.0:
            # Clamp minor overshoot cleanly instead of failing on floating-point noise.
            if x >= 1.0 or y >= 1.0:
                continue
            ix = round(x * SCALE)
            iy = round(y * SCALE)
            iw = max(1, min(SCALE - ix, math.floor(w * SCALE)))
            ih = max(1, min(SCALE - iy, math.floor(h * SCALE)))
            x = ix / SCALE
            y = iy / SCALE
            w = iw / SCALE
            h = ih / SCALE
            while iw > 0 and x + w > 1.0:
                iw -= 1
                w = iw / SCALE
            while ih > 0 and y + h > 1.0:
                ih -= 1
                h = ih / SCALE
            if w <= 0.0 or h <= 0.0 or x + w > 1.0 or y + h > 1.0:
                continue
        key = (x, y, w, h)
        if key in seen:
            continue
        seen.add(key)
        out.append({"x": x, "y": y, "w": w, "h": h})
        if len(out) >= max_marks:
            break
    return out


def commits_match(expected: str, actual: str) -> bool:
    """Return True if commits match identically or share a valid >=7-char hex prefix."""
    a = (expected or "").strip().lower()
    b = (actual or "").strip().lower()
    if not a or not b:
        return False
    if a == b:
        return True
    if not (HEX_COMMIT_RE.match(a) and HEX_COMMIT_RE.match(b)):
        return False
    return a.startswith(b) or b.startswith(a)


def is_program_managed_case(case: dict[str, Any]) -> bool:
    """Mirror CDS parseDesignAnswer rules for CDS-program-managed acceptance cases."""
    way_id = str(case.get("wayId") or "")
    if way_id in ("visual", "mece"):
        return True
    if way_id == "smoke" and case.get("screenId"):
        return True
    for assertion in case.get("assertions") or []:
        if (assertion.get("scoring") or assertion.get("type")) == "image":
            return True
    return False


def _is_valid_evidence_url(url: str, project_id: str = "") -> bool:
    raw = (url or "").strip()
    if not raw:
        return False
    if project_id:
        from urllib.parse import quote

        prefix = f"/api/projects/{quote(project_id, safe='')}/design/artifacts/"
        if raw.startswith(prefix) and re.match(r"^[a-z0-9-]{1,160}$", raw[len(prefix) :], re.I):
            return True
    try:
        parsed = urlparse(raw)
    except ValueError:
        return False
    host = (parsed.hostname or "").lower().strip("[]")
    if parsed.scheme not in ("http", "https") or parsed.username or parsed.password:
        return False
    if "." not in host or host in FORBIDDEN_LOCAL_HOSTS or host.endswith((".localhost", ".local")):
        return False
    if re.match(r"^(127\.|10\.|0\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)", host):
        return False
    if ":" in host:
        return False
    return True


def _extract_entry_marks(entry: dict[str, Any]) -> list[dict[str, float]]:
    if entry.get("marks"):
        validated = validate_unit_marks(entry["marks"])
        if validated:
            return validated
    if entry.get("pixelBoxes") and entry.get("viewport"):
        return normalize_marks(entry["pixelBoxes"], entry["viewport"])
    return []


def _screen_slot(case: dict[str, Any]) -> str:
    return f"{case['screenId']}/{case['slot']}" if case.get("screenId") and case.get("slot") else ""


def match_entries_for_case(
    case: dict[str, Any], manifest: list[dict[str, Any]], *, shared_slot: bool = False,
) -> list[dict[str, Any]]:
    """Find manifest entries mapped to the given CDS AcceptanceCase."""
    cid = str(case.get("caseId") or "")
    if not cid:
        return []
    direct = [
        row
        for row in manifest
        if row.get("caseId") == cid or (isinstance(row.get("caseIds"), list) and cid in row["caseIds"])
    ]
    if direct:
        return direct
    # Legacy slot targeting is a fallback only for rows without a case assignment.
    slot_key = _screen_slot(case)
    if not slot_key:
        return []
    unassigned = [row for row in manifest if not row.get("caseId") and not row.get("caseIds")]
    exact = [row for row in unassigned if row.get("slotId") == cid]
    if exact:
        return exact
    by_slot = [row for row in unassigned if row.get("slotId") == slot_key]
    if by_slot and shared_slot:
        raise DesignAcceptanceError(
            "ambiguous_slot",
            f"画面 {slot_key} 对应多项检查。请为 {cid} 指定 caseId，共用截图时用 caseIds 列出适用项。",
        )
    return by_slot


def build_case_submission(
    case: dict[str, Any],
    matched_entries: list[dict[str, Any]],
    *,
    locked_commit: str,
    asset_urls: dict[str, str],
    project_id: str = "",
    extra_observations: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Assemble credential-free CDS AcceptanceSubmission payload ({ submissionId, evidence })."""
    cid = str(case.get("caseId") or "")
    if is_program_managed_case(case):
        raise DesignAcceptanceError(
            "program_capture_required",
            f"检查项 {cid} 由 CDS 程序取证，不能以人工/技能答案覆盖。",
        )
    if not locked_commit:
        raise DesignAcceptanceError("missing_commit", f"任务缺少锁定 commit，无法构建 {cid} 证据。")

    assertions = case.get("assertions") or []
    if not assertions:
        raise DesignAcceptanceError("invalid_question", f"检查项 {cid} 缺少断言定义。")
    if not matched_entries:
        raise DesignAcceptanceError("missing_evidence", f"检查项 {cid} 没有匹配的实测截图或观测记录。")

    idle_tokens = {"未执行", "not-run", "idle", "pending"}
    fail_tokens = {"不通过", "fail", "failed"}
    executed_entries = [
        e
        for e in matched_entries
        if str(e.get("status") or "").strip().lower() not in idle_tokens
        and str(e.get("manualStatus") or "").strip().lower() not in idle_tokens
        and str(e.get("automatedStatus") or "").strip().lower() not in idle_tokens
    ]
    if not executed_entries:
        raise DesignAcceptanceError(
            "unexecuted_entry",
            f"检查项 {cid} 对应截图记录为未执行状态（not-run/idle），跳过回填以保留任务覆盖缺口。",
        )
    for entry in executed_entries:
        obs_commit = str(entry.get("commit") or "").strip()
        if obs_commit and not commits_match(obs_commit, locked_commit):
            raise DesignAcceptanceError(
                "evidence_commit_mismatch",
                f"检查项 {cid} 截图 commit ({obs_commit}) 与任务锁定 commit ({locked_commit}) 不一致。",
            )

    def _is_entry_blocking_failed(e: dict[str, Any]) -> bool:
        e_warns = [str(w) for w in (e.get("warnings") or []) if str(w).strip()]
        e_manual_fail = (
            str(e.get("manualStatus") or "").strip().lower() in fail_tokens
            or str(e.get("status") or "").strip().lower() in fail_tokens
        )
        e_fsev = str(e.get("failureSeverity") or "").strip().upper()
        e_nonblock = bool(e.get("failureEvidence")) and e_fsev in {"P2", "P3"} and not e_manual_fail
        return (not e_nonblock) and (
            str(e.get("automatedStatus") or "").strip().lower() in fail_tokens
            or e_manual_fail
            or bool(e_warns)
            or bool(e.get("failureEvidence"))
        )

    extra_obs = extra_observations or {}
    evidence: list[dict[str, Any]] = []
    for assertion in assertions:
        aid = str(assertion.get("id") or "")
        atype = assertion.get("scoring") or assertion.get("type")
        explicit = any(e.get("assertionId") == aid for e in matched_entries)
        if explicit:
            candidates = [e for e in executed_entries if e.get("assertionId") == aid]
            if not candidates:
                raise DesignAcceptanceError("unexecuted_entry", f"检查项 {cid}/{aid} 尚未执行。")
        else:
            candidates = [e for e in executed_entries if not e.get("assertionId")]
            if not candidates:
                raise DesignAcceptanceError(
                    "missing_assertion_evidence",
                    f"检查项 {cid} 缺少断言 {aid} 的证据。请补充对应的实测记录并标明 assertionId。",
                )
        entry = next((e for e in candidates if _is_entry_blocking_failed(e)), candidates[0])
        can_use_entry_scalar = explicit or len(assertions) == 1

        entry_name = str(entry.get("name") or "")
        entry_path = str(entry.get("path") or "")
        raw_url = (
            asset_urls.get(entry_name)
            or asset_urls.get(entry_path)
            or entry.get("evidenceUrl")
            or entry.get("url")
            or ""
        )
        marks = _extract_entry_marks(entry)
        warnings = [str(w) for w in (entry.get("warnings") or []) if str(w).strip()]
        manual_failed = (
            str(entry.get("manualStatus") or "").strip().lower() in fail_tokens
            or str(entry.get("status") or "").strip().lower() in fail_tokens
        )
        fail_sev = str(entry.get("failureSeverity") or "").strip().upper()
        non_blocking_fe = (
            bool(entry.get("failureEvidence"))
            and fail_sev in {"P2", "P3"}
            and not manual_failed
        )
        auto_failed = (
            not non_blocking_fe
            and (
                str(entry.get("automatedStatus") or "").strip().lower() in fail_tokens
                or manual_failed
                or bool(warnings)
                or bool(entry.get("failureEvidence"))
            )
        )
        base_caption = str(entry.get("caption") or case.get("title") or cid).strip()
        if auto_failed and entry.get("failureReason"):
            caption = f"{base_caption}（失败：{entry['failureReason']}）"
        elif auto_failed and warnings:
            caption = f"{base_caption}（告警：{'; '.join(warnings[:2])}）"
        else:
            caption = base_caption
        caption = caption[:1000] if caption else cid

        obs_for_aid = extra_obs.get(aid) if isinstance(extra_obs.get(aid), dict) else {}
        actual_text = entry.get("actualText") if can_use_entry_scalar else None
        if actual_text is None and "text" in obs_for_aid:
            actual_text = obs_for_aid.get("text")
        actual_value = entry.get("actualValue") if can_use_entry_scalar else None
        if actual_value is None and "value" in obs_for_aid:
            actual_value = obs_for_aid.get("value")

        if atype == "review":
            if not raw_url or not _is_valid_evidence_url(str(raw_url), project_id):
                raise DesignAcceptanceError(
                    "missing_image",
                    f"检查项 {cid} (review/{aid}) 缺少有效的线上截图 URL。",
                )
            if not marks:
                raise DesignAcceptanceError(
                    "missing_marks",
                    f"检查项 {cid} (review/{aid}) 缺少 [0, 1] 归一化圈注 marks。",
                )
            item: dict[str, Any] = {
                "kind": "image",
                "assertionId": aid,
                "commit": locked_commit,
                "caption": caption,
                "url": str(raw_url),
                "marks": marks,
            }
            if isinstance(actual_text, str) and actual_text:
                item["text"] = actual_text[:8000]
            evidence.append(item)
            continue

        if atype == "equal":
            expected = assertion.get("expected")
            if expected is None:
                raise DesignAcceptanceError("invalid_question", f"检查项 {cid}/{aid} 缺少锁定预期。")
            kind = entry.get("evidenceKind") or ("image" if raw_url and _is_valid_evidence_url(str(raw_url), project_id) else "trace")
            if kind == "image" and not (raw_url and _is_valid_evidence_url(str(raw_url), project_id)):
                kind = "trace"
            item = {
                "kind": kind,
                "assertionId": aid,
                "commit": locked_commit,
                "caption": caption,
            }
            if kind == "image":
                item["url"] = str(raw_url)
                if marks:
                    item["marks"] = marks
            if isinstance(expected, (int, float)) and not isinstance(expected, bool):
                if actual_value is None or not math.isfinite(float(actual_value)):
                    raise DesignAcceptanceError(
                        "missing_value",
                        f"检查项 {cid}/{aid} 需要数值实测结果 (actualValue)。",
                    )
                val_num = float(actual_value)
                if auto_failed and val_num == float(expected):
                    raise DesignAcceptanceError(
                        "inconsistent_failure_value",
                        f"检查项 {cid}/{aid} 存在自动失败告警，不能提交与预期相等的数值。",
                    )
                item["value"] = int(val_num) if val_num.is_integer() and isinstance(actual_value, int) else val_num
            else:
                if actual_text is not None:
                    text_val = str(actual_text)
                    if auto_failed and text_val == str(expected):
                        text_val = f"failed: {warnings[0] if warnings else (entry.get('failureReason') or caption)}"
                elif auto_failed:
                    text_val = f"failed: {warnings[0] if warnings else (entry.get('failureReason') or caption)}"
                elif (
                    str(expected) == "flow-matched"
                    and (entry.get("automatedStatus") == "通过" or non_blocking_fe)
                    and not manual_failed
                ):
                    # 仅针对 CDS 内置 handoffPlan 流程哨兵协议词 'flow-matched' 允许由自动流程通过态映射；
                    # 其余真实文本 equal 断言必须由取证方提供实测 actualText，严格恪守答判分离。
                    text_val = "flow-matched"
                else:
                    raise DesignAcceptanceError(
                        "missing_observation",
                        f"检查项 {cid}/{aid} 未提供实测 actualText（禁止将预期值直接抄作实测结果）。",
                    )
                item["text"] = text_val[:8000]
            evidence.append(item)
            continue

        if atype == "number":
            if actual_value is None or isinstance(actual_value, bool):
                raise DesignAcceptanceError("missing_value", f"检查项 {cid}/{aid} 需要有限数值 actualValue。")
            try:
                num_val = float(actual_value)
            except (TypeError, ValueError) as exc:
                raise DesignAcceptanceError("missing_value", f"检查项 {cid}/{aid} 的 actualValue 非数字。") from exc
            if not math.isfinite(num_val):
                raise DesignAcceptanceError("missing_value", f"检查项 {cid}/{aid} 的 actualValue 不是有限数值。")
            kind = entry.get("evidenceKind") or ("image" if raw_url and _is_valid_evidence_url(str(raw_url), project_id) else "trace")
            if kind == "image" and not (raw_url and _is_valid_evidence_url(str(raw_url), project_id)):
                kind = "trace"
            item = {
                "kind": kind,
                "assertionId": aid,
                "commit": locked_commit,
                "caption": caption,
                "value": num_val,
            }
            if kind == "image":
                item["url"] = str(raw_url)
                if marks:
                    item["marks"] = marks
            if isinstance(actual_text, str) and actual_text:
                item["text"] = actual_text[:8000]
            evidence.append(item)
            continue

        raise DesignAcceptanceError(
            "judge_type_unavailable",
            f"检查项 {cid}/{aid} 使用不支持的判法类型：{atype}",
        )

    # Whitelist keys explicitly and never include leaseToken.
    cleaned_evidence = [
        {k: v for k, v in row.items() if k in EVIDENCE_ALLOWED_KEYS and v is not None}
        for row in evidence
    ]
    digest = hashlib.sha256(
        json.dumps(
            {"caseId": cid, "commit": locked_commit, "evidence": cleaned_evidence},
            sort_keys=True,
            ensure_ascii=False,
        ).encode("utf-8")
    ).hexdigest()
    return {
        "submissionId": f"kvb-{digest[:24]}",
        "evidence": cleaned_evidence,
    }


def resolve_task_context(
    runner: Callable[[list[str]], Any],
    *,
    task_id: str = "",
    design_id: str = "",
    run_id: str = "",
    expected_commit: str = "",
    expected_project: str = "",
    agent: str = "create-visual-test-to-kb",
    claim: bool = True,
    require_unbound: bool = False,
) -> dict[str, Any]:
    """Resolve taskId (--task-id or --design + --run), check commit consistency, and claim lease."""
    tid = (task_id or "").strip()
    did = (design_id or "").strip()
    rid = (run_id or "").strip()
    resolved_run: dict[str, Any] = {}

    if not tid and not did:
        raise DesignAcceptanceError("missing_task_ref", "请传入 --task-id 或 --design 以绑定设计验收任务。")

    def load_run(design: str) -> dict[str, Any]:
        cmd = ["design", "result", design]
        if rid:
            cmd.extend(["--run", rid])
        data = runner(cmd)
        item = data.get("run") or {}
        if rid and item.get("id") != rid:
            raise DesignAcceptanceError("run_mismatch", "回读的运行与指定轮次不一致。")
        return item

    if did:
        resolved_run = load_run(did)
        from_run = str(resolved_run.get("taskId") or "").strip()
        if not from_run:
            raise DesignAcceptanceError("design_task_not_found", f"稿件 {did} 尚未锁定结构化验收任务。")
        if tid and tid != from_run:
            raise DesignAcceptanceError("task_mismatch", "指定任务与设计轮次不一致。")
        tid = from_run

    got = runner(["acceptance", "get", tid])
    task = (got.get("task") if isinstance(got, dict) and "task" in got else got) or {}
    if not isinstance(task, dict) or task.get("id") != tid:
        raise DesignAcceptanceError("task_not_found", f"无法核对结构化验收任务 {tid}。")
    if expected_project and task.get("projectId") != expected_project:
        raise DesignAcceptanceError("project_mismatch", "验收任务与报告的项目不一致，请核对 CDS 项目编号。")
    if did and task.get("designId") != did:
        raise DesignAcceptanceError("design_mismatch", "任务不属于指定稿件。")
    if rid and not did:
        if not task.get("designId"):
            raise DesignAcceptanceError("design_mismatch", "独立任务无法绑定其他稿件的轮次。")
        resolved_run = load_run(task["designId"])
    if resolved_run and (resolved_run.get("taskId") != tid or
                         (resolved_run.get("version") is not None and resolved_run["version"] != task.get("version"))):
        raise DesignAcceptanceError("task_mismatch", "指定任务与设计轮次或版本不一致。")
    locked_commit = str(task.get("commit") or "").strip()
    if (expected_commit or resolved_run) and not locked_commit:
        raise DesignAcceptanceError("commit_mismatch", "缺少可核对的任务提交，不能绑定。")
    if expected_commit and not commits_match(expected_commit, locked_commit):
        raise DesignAcceptanceError(
            "commit_mismatch",
            f"实测提交 {expected_commit} 与任务 {tid} 锁定提交 {locked_commit} 不一致。",
        )
    run_commit = str(resolved_run.get("commit") or "").strip()
    if resolved_run and not commits_match(run_commit, locked_commit):
        raise DesignAcceptanceError(
            "commit_mismatch",
            f"轮次提交 {run_commit} 与任务 {tid} 锁定提交 {locked_commit} 不一致。",
        )

    lease_claimed = False
    status = str(task.get("status") or "")
    if require_unbound:
        if status == "cancelled":
            raise DesignAcceptanceError("task_cancelled", f"验收任务 {tid} 已取消，请核对当前轮次。")
        existing = (task.get("report") or {}).get("id")
        if existing:
            raise DesignAcceptanceError("report_conflict", f"验收任务 {tid} 已绑定报告 {existing}，请复用这份报告。")
    reused_existing = False
    if claim and status not in ("completed", "cancelled"):
        if status == "running":
            try:
                hb_data = runner(["acceptance", "heartbeat", tid])
                if isinstance(hb_data, dict) and isinstance(hb_data.get("task"), dict):
                    hb_task = hb_data["task"]
                    task = {**task, **{k: v for k, v in hb_task.items() if v is not None and v != [] and v != {}}}
                lease_claimed = True
                reused_existing = True
            except DesignAcceptanceError:
                reused_existing = False
        if not reused_existing:
            claim_data = runner(["acceptance", "claim", tid, "--agent", agent or "create-visual-test-to-kb"])
            if isinstance(claim_data, dict) and isinstance(claim_data.get("task"), dict):
                claimed_task = claim_data["task"]
                task = {**task, **{k: v for k, v in claimed_task.items() if v is not None and v != [] and v != {}}}
            lease_claimed = True

    return {
        "taskId": str(task["id"]),
        "projectId": str(task.get("projectId") or ""),
        "designId": str(task.get("designId") or did or ""),
        "runId": str(resolved_run.get("id") or rid or ""),
        "version": task.get("version"),
        "commit": locked_commit,
        "status": str(task.get("status") or ""),
        "leaseClaimed": lease_claimed,
        "leaseReused": reused_existing,
        "task": task,
    }


def backfill_task_results(
    runner: Callable[[list[str]], Any],
    task: dict[str, Any],
    manifest: list[dict[str, Any]],
    asset_urls: dict[str, str],
    *,
    extra_observations: dict[str, dict[str, Any]] | None = None,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Backfill matched manifest entries into CDS AcceptanceTask via cdscli acceptance result."""
    tid = str(task["id"])
    project_id = str(task.get("projectId") or "")
    locked_commit = str(task.get("commit") or "")
    results_map = task.get("results") or {}
    obs_by_case = extra_observations or {}

    submitted: list[dict[str, Any]] = []
    skipped_program: list[str] = []
    skipped_locked: list[str] = []
    unmatched_cases: list[str] = []
    errors: list[dict[str, str]] = []

    cases = task.get("cases") or []
    # Count even previously submitted cases. A retry must not change which
    # evidence a screen can stand for just because one result is now locked.
    slots = Counter(_screen_slot(c) for c in cases if not is_program_managed_case(c))
    for case in cases:
        cid = str(case.get("caseId") or "")
        if not cid:
            continue
        if is_program_managed_case(case):
            skipped_program.append(cid)
            continue

        existing = results_map.get(cid)
        existing_status = existing.get("status") if isinstance(existing, dict) else None
        if existing_status and existing_status not in ("not-run", "fail"):
            skipped_locked.append(cid)
            continue

        try:
            matched = match_entries_for_case(case, manifest, shared_slot=slots[_screen_slot(case)] > 1)
            if not matched:
                unmatched_cases.append(cid)
                continue
            payload = build_case_submission(
                case,
                matched,
                locked_commit=locked_commit,
                asset_urls=asset_urls,
                project_id=project_id,
                extra_observations=obs_by_case.get(cid),
            )
        except DesignAcceptanceError as exc:
            if exc.code == "unexecuted_entry":
                unmatched_cases.append(cid)
            else:
                errors.append({"caseId": cid, "code": exc.code, "message": exc.message})
            continue

        if "leaseToken" in payload:
            raise DesignAcceptanceError("security_violation", "内部错误：回填载荷绝不能包含 leaseToken。")

        if not dry_run:
            tmp_path = ""
            try:
                with tempfile.NamedTemporaryFile(
                    mode="w", suffix=".json", prefix="cds-acc-", delete=False, encoding="utf-8"
                ) as tf:
                    json.dump(payload, tf, ensure_ascii=False)
                    tmp_path = tf.name
                runner(["acceptance", "result", tid, "--case", cid, "--file", tmp_path])
            except DesignAcceptanceError as exc:
                errors.append({"caseId": cid, "code": exc.code, "message": exc.message})
                continue
            finally:
                if tmp_path and os.path.exists(tmp_path):
                    os.unlink(tmp_path)

        submitted.append(
            {
                "caseId": cid,
                "submissionId": payload["submissionId"],
                "evidenceCount": len(payload["evidence"]),
            }
        )

    matched_ids = {row["caseId"] for row in submitted} | set(skipped_locked) | set(skipped_program)
    unmatched_manifest = [
        str(row.get("caseId"))
        for row in manifest
        if row.get("caseId") and str(row.get("caseId")) not in matched_ids and not any(e["caseId"] == row.get("caseId") for e in errors)
    ]

    return {
        "taskId": tid,
        "submitted": submitted,
        "skippedProgram": skipped_program,
        "skippedLocked": skipped_locked,
        "unmatchedCases": unmatched_cases,
        "unmatchedManifest": unmatched_manifest,
        "errors": errors,
    }


def finalize_and_bind_task(
    runner: Callable[[list[str]], Any],
    task_id: str,
    report_id: str,
    *,
    has_lease: bool = True,
    release_on_pending: bool = True,
) -> dict[str, Any]:
    """Both archive modes bind the same verified HTML report before touching the lease."""
    task = resolve_task_context(runner, task_id=task_id, claim=False)["task"]
    status = task.get("status")
    if status not in ("pending", "running", "completed"):
        raise DesignAcceptanceError("task_unavailable", f"任务 {task_id} 已取消或状态不明，请核对当前轮次。")
    existing = (task.get("report") or {}).get("id")
    if existing and existing != report_id:
        raise DesignAcceptanceError("report_conflict", f"任务 {task_id} 已绑定报告 {existing}，请保留原报告。")

    # CDS checks the immutable project/task, commit, durable content and competing bindings.
    # An incomplete standalone Markdown task is ineligible here and stays untouched.
    bound = runner(["acceptance", "bind-report", task_id, "--report", report_id])
    receipt = bound.get("task") if isinstance(bound, dict) else None
    if (not isinstance(receipt, dict) or receipt.get("id") != task_id
            or (receipt.get("report") or {}).get("id") != report_id
            or (bound.get("report") or receipt["report"]).get("id") != report_id):
        raise DesignAcceptanceError("receipt_mismatch", "无法确认任务与报告的绑定回执，请回读原任务后重试。")

    action = "skipped"
    before = status
    status = receipt.get("status", status)
    if has_lease and before == status == "running":
        try:
            result = runner(["acceptance", "complete", task_id])
            action = "completed"
        except DesignAcceptanceError as exc:
            if not release_on_pending or exc.code != "questions_pending":
                raise
            result = runner(["acceptance", "release", task_id])
            action = "released"
        settled = result.get("task") if isinstance(result, dict) else None
        if (not isinstance(settled, dict) or settled.get("id") != task_id
                or settled.get("status") not in ("pending", "completed")):
            raise DesignAcceptanceError("receipt_mismatch", "报告已关联，请回读原任务核对处理状态。")
        status = settled["status"]
        if action == "completed" and status == "pending":
            action = "pending-review"
    return {
        "taskId": task_id,
        "reportId": report_id,
        "leaseAction": action,
        "taskStatus": status,
        "report": receipt["report"],
    }


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="开页核验后将原报告绑定到本轮设计验收任务")
    parser.add_argument("--cds-cli", default="")
    parser.add_argument("--task-id", required=True)
    parser.add_argument("--report-id", required=True)
    args = parser.parse_args()
    try:
        summary = finalize_and_bind_task(
            lambda cmd: run_cds_cli_json(cmd, cds_cli=args.cds_cli), args.task_id, args.report_id,
        )
    except DesignAcceptanceError as error:
        sys.exit(f"{error.code} {error.message[:240]}")
    print(json.dumps(summary, ensure_ascii=False))
