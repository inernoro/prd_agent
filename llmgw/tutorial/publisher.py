#!/usr/bin/env python3
"""校验并受控发布《模型网关权威教程》。仅使用 Python 标准库。"""

from __future__ import annotations

import argparse
import dataclasses
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid
from typing import Any, Protocol


ROOT = Path(__file__).resolve().parent
DEFAULT_MANIFEST = ROOT / "manifest.json"
DEFAULT_EVIDENCE_MAP = ROOT / "evidence-map.json"
DEFAULT_MAINTENANCE_MAP = ROOT / "maintenance-map.json"
PUBLISHER_PATH = "/api/open/document-store/publisher"
REQUIRED_SECTIONS = (
    "真实触发场景",
    "开始前检查",
    "跟我一步步做",
    "怎么证明做好了",
    "翻车了怎么补救",
    "本篇小结",
    "下一篇",
)
EXPECTED_STORY_FOLDERS = (
    "story-init",
    "story-daily",
    "story-incident",
    "story-team-prod",
    "story-reference",
)
LEGACY_SOURCE_PREFIXES = ("chapter-", "practical-")
IMAGE_PLACEHOLDERS = (
    re.compile(r"\{\{\s*IMG\s*:", re.IGNORECASE),
    re.compile(r"(?:TODO_IMAGE|IMAGE_PLACEHOLDER|待补图|图片待补)", re.IGNORECASE),
    re.compile(r"data:image/", re.IGNORECASE),
)
EMOJI_RE = re.compile("[\U0001F000-\U0001FAFF\U00002600-\U000027BF]")
SUSPECT_SECRET_RE = re.compile(r"(?:gwk|sk-ak|sk)-[A-Za-z0-9_-]{16,}")
SELF_REPORTED_TENANT_RE = re.compile(r"(?:[?&]tenantId=|[\"']tenantId[\"']\s*:)", re.IGNORECASE)
MARKDOWN_IMAGE_RE = re.compile(r"!\[[^\]]*\]\((https://[^)\s]+)\)")
NUMBERED_STEP_RE = re.compile(r"(?m)^\d+\. [^\n]+$")
CHAPTER_REFERENCE_RE = re.compile(r"第\s*(\d{1,2})\s*章")
WIKILINK_RE = re.compile(r"\[\[([^\]|\n]+)(?:\|[^\]\n]+)?\]\]")
CODE_PROTECTED_RE = re.compile(r"```.*?```|~~~.*?~~~|`+[^`\n]*`+", re.DOTALL)
CHAPTER_REFERENCE_PROTECTED_RE = re.compile(
    r"```.*?```|~~~.*?~~~|`+[^`\n]*`+|\[\[[^\]\n]+\]\]|!?\[[^\]\n]*\]\((?:[^()\n]|\([^()\n]*\))*\)",
    re.DOTALL,
)


def load_evidence_policy(path: Path = DEFAULT_EVIDENCE_MAP) -> tuple[int, int, int]:
    """从证据 SSOT 读取发布阈值，避免发布器与证据表各维护一份。"""
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
        return (
            int(payload["minimumImagesPerChapter"]),
            int(payload["minimumUniqueImages"]),
            int(payload["minimumEvidenceReferences"]),
        )
    except (OSError, KeyError, TypeError, ValueError, json.JSONDecodeError) as exc:
        raise RuntimeError(f"无法读取教程证据阈值 {path}: {exc}") from exc


MIN_IMAGES_PER_CHAPTER, MIN_UNIQUE_IMAGES, MIN_EVIDENCE_REFERENCES = load_evidence_policy()
GRAPH_GENERATOR = "llmgw-tutorial-publisher"


class TutorialError(RuntimeError):
    pass


class ApiConflict(TutorialError):
    pass


@dataclasses.dataclass(frozen=True)
class SourceNode:
    source_id: str
    kind: str
    title: str
    source_path: str
    content: str
    source_sha256: str
    parent_source_id: str | None
    summary: str | None
    sort_order: float | None
    tags: list[str]
    metadata: dict[str, str]


@dataclasses.dataclass(frozen=True)
class TutorialSource:
    manifest_path: Path
    publisher: str
    title: str
    primary_source_id: str
    manifest_sha256: str
    nodes: list[SourceNode]
    category: str = "模型网关权威教程"
    retired_source_ids: tuple[str, ...] = ()


@dataclasses.dataclass(frozen=True)
class PlanItem:
    node: SourceNode
    action: str
    expected_updated_at: str | None
    last_applied_sha256: str | None
    reason: str
    expected_sha256: str | None = None
    expected_metadata_sha256: str | None = None


class PublisherGateway(Protocol):
    def snapshot(self, store_id: str, publisher: str) -> dict[str, Any]: ...
    def put_node(self, store_id: str, source_id: str, body: dict[str, Any]) -> dict[str, Any]: ...
    def set_primary(self, store_id: str, body: dict[str, Any]) -> dict[str, Any]: ...
    def delete_created_node(self, store_id: str, source_id: str, query: dict[str, str]) -> dict[str, Any]: ...
    def retire_node(self, store_id: str, source_id: str, body: dict[str, Any]) -> dict[str, Any]: ...
    def get_link_graph(self, store_id: str, publisher: str) -> dict[str, Any]: ...
    def save_link_graph_draft(self, store_id: str, body: dict[str, Any]) -> dict[str, Any]: ...
    def publish_link_graph(self, store_id: str, body: dict[str, Any]) -> dict[str, Any]: ...


def sha256_text(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def normalized_text(path: Path) -> str:
    try:
        text = path.read_text(encoding="utf-8")
    except UnicodeDecodeError as exc:
        raise TutorialError(f"{path}: 不是 UTF-8 文本") from exc
    return text.replace("\r\n", "\n").replace("\r", "\n")


def link_chapter_references(content: str, current_number: int, titles: dict[int, str]) -> str:
    """把正文中的跨章节字面引用变成可点击双链，同时保护代码和已有链接。"""
    protected = [(match.start(), match.end()) for match in CHAPTER_REFERENCE_PROTECTED_RE.finditer(content)]
    replacements: list[tuple[int, int, str]] = []
    protected_index = 0
    consumed_until = 0
    for match in CHAPTER_REFERENCE_RE.finditer(content):
        if match.start() < consumed_until:
            continue
        while protected_index < len(protected) and protected[protected_index][1] <= match.start():
            protected_index += 1
        if protected_index < len(protected):
            start, end = protected[protected_index]
            if start <= match.start() < end:
                continue
        target_number = int(match.group(1))
        title = titles.get(target_number)
        if title is None or target_number == current_number:
            continue
        if content.startswith(title, match.start()):
            replace_end = match.start() + len(title)
            replacement = f"[[{title}]]"
        else:
            replace_end = match.end()
            replacement = f"[[{title}|{match.group(0)}]]"
        replacements.append((match.start(), replace_end, replacement))
        consumed_until = replace_end

    if not replacements:
        return content
    output = content
    for start, end, replacement in reversed(replacements):
        output = output[:start] + replacement + output[end:]
    return output


def _safe_source_path(root: Path, value: str) -> Path:
    target = (root / value).resolve()
    try:
        target.relative_to(root.resolve())
    except ValueError as exc:
        raise TutorialError(f"sourcePath 越出教程目录: {value}") from exc
    return target


def _section_positions(content: str, source_path: str) -> list[int]:
    positions: list[int] = []
    for section in REQUIRED_SECTIONS:
        match = re.search(rf"^##\s+{re.escape(section)}\s*$", content, re.MULTILINE)
        if not match:
            raise TutorialError(f"{source_path}: 缺少二级标题“{section}”")
        positions.append(match.start())
    if positions != sorted(positions):
        raise TutorialError(f"{source_path}: 教程段落顺序不正确")
    return positions


def _strip_protected(content: str, pattern: re.Pattern[str]) -> str:
    return pattern.sub(lambda match: " " * len(match.group(0)), content)


def find_unresolved_wikilinks(content: str, known_titles: set[str]) -> list[str]:
    stripped = _strip_protected(content, CODE_PROTECTED_RE)
    return [
        match.group(1).strip()
        for match in WIKILINK_RE.finditer(stripped)
        if match.group(1).strip() not in known_titles
    ]


def find_legacy_chapter_references(content: str) -> list[str]:
    stripped = _strip_protected(content, CHAPTER_REFERENCE_PROTECTED_RE)
    return [match.group(0) for match in CHAPTER_REFERENCE_RE.finditer(stripped)]


def _validate_story(node: SourceNode, next_title: str | None, known_titles: set[str]) -> None:
    content = node.content
    if len(content) < 1200:
        raise TutorialError(f"{node.source_path}: 正文过短，至少需要 1200 个字符")
    if len(re.findall(r"^#\s+", content, re.MULTILINE)) != 1:
        raise TutorialError(f"{node.source_path}: 必须且只能有一个一级标题")
    _section_positions(content, node.source_path)
    doing = content.split("## 跟我一步步做\n", 1)[1].split("## 怎么证明做好了\n", 1)[0]
    steps = list(NUMBERED_STEP_RE.finditer(doing))
    if len(steps) < 4:
        raise TutorialError(f"{node.source_path}: “跟我一步步做”至少需要 4 个编号步骤")
    failure_start = content.index("## 翻车了怎么补救")
    failure_end = content.index("## 本篇小结")
    failure_section = content[failure_start:failure_end]
    failures = re.findall(r"^(?:###\s+|[-*]\s+)", failure_section, re.MULTILINE)
    if len(failures) < 3:
        raise TutorialError(f"{node.source_path}: “翻车了怎么补救”至少需要 3 个具体分支")
    next_section = content[content.rfind("## 下一篇") :]
    if next_title and f"[[{next_title}]]" not in next_section:
        raise TutorialError(f"{node.source_path}: 下一篇没有用可点击双链指向“{next_title}”")
    if next_title is None and not re.search(r"(?:全书|全部故事线|本书|教程).*(?:完成|结束)", next_section):
        raise TutorialError(f"{node.source_path}: 最后一篇必须明确全书完成")
    for pattern in IMAGE_PLACEHOLDERS:
        if pattern.search(content):
            raise TutorialError(f"{node.source_path}: 存在未解析图片占位符或内嵌图片")
    if EMOJI_RE.search(content):
        raise TutorialError(f"{node.source_path}: 包含禁止的 emoji 字符")
    if SUSPECT_SECRET_RE.search(content):
        raise TutorialError(f"{node.source_path}: 包含疑似真实密钥")
    if SELF_REPORTED_TENANT_RE.search(content):
        raise TutorialError(f"{node.source_path}: 出现请求自报 tenantId 的示例")
    legacy_refs = find_legacy_chapter_references(content)
    if legacy_refs:
        raise TutorialError(f"{node.source_path}: 存在遗留的旧版章节引用: {', '.join(legacy_refs)}")
    bad_links = find_unresolved_wikilinks(content, known_titles)
    if bad_links:
        raise TutorialError(f"{node.source_path}: 存在无法解析的跨篇双链: {', '.join(bad_links)}")
    image_urls = MARKDOWN_IMAGE_RE.findall(content)
    if len(image_urls) < MIN_IMAGES_PER_CHAPTER:
        raise TutorialError(
            f"{node.source_path}: 每篇至少需要 {MIN_IMAGES_PER_CHAPTER} 张按操作圈选的截图，当前 {len(image_urls)} 张")
    for index, step in enumerate(steps):
        end = steps[index + 1].start() if index + 1 < len(steps) else len(doing)
        if not MARKDOWN_IMAGE_RE.search(doing[step.end():end]):
            raise TutorialError(
                f"{node.source_path}: 编号步骤下方缺少就近圈选图：{step.group(0)}")


def load_and_validate(manifest_path: Path = DEFAULT_MANIFEST) -> TutorialSource:
    manifest_path = manifest_path.resolve()
    try:
        raw = normalized_text(manifest_path)
        manifest = json.loads(raw)
    except (OSError, json.JSONDecodeError) as exc:
        raise TutorialError(f"无法读取 manifest: {exc}") from exc
    if manifest.get("schemaVersion") != 1:
        raise TutorialError("manifest.schemaVersion 必须为 1")
    publisher = manifest.get("publisher")
    if not isinstance(publisher, str) or not re.fullmatch(r"[a-z0-9][a-z0-9._-]{1,127}", publisher):
        raise TutorialError("manifest.publisher 不合法")
    root = manifest_path.parent
    raw_nodes = manifest.get("nodes")
    if not isinstance(raw_nodes, list) or not raw_nodes:
        raise TutorialError("manifest.nodes 不能为空")
    nodes: list[SourceNode] = []
    source_ids: set[str] = set()
    for raw_node in raw_nodes:
        if not isinstance(raw_node, dict):
            raise TutorialError("manifest.nodes 每项必须是对象")
        source_id = raw_node.get("sourceId")
        kind = raw_node.get("kind")
        source_path = raw_node.get("sourcePath")
        title = raw_node.get("title")
        if not isinstance(source_id, str) or not re.fullmatch(r"[a-z0-9][a-z0-9._-]{1,127}", source_id):
            raise TutorialError(f"sourceId 不合法: {source_id!r}")
        if source_id in source_ids:
            raise TutorialError(f"sourceId 重复: {source_id}")
        source_ids.add(source_id)
        if kind not in ("folder", "document"):
            raise TutorialError(f"{source_id}: kind 必须是 folder 或 document")
        if not isinstance(title, str) or not title.strip():
            raise TutorialError(f"{source_id}: title 不能为空")
        if not isinstance(source_path, str) or not source_path:
            raise TutorialError(f"{source_id}: sourcePath 不能为空")
        content = ""
        if kind == "document":
            path = _safe_source_path(root, source_path)
            if not path.is_file():
                raise TutorialError(f"{source_path}: 源文件不存在")
            content = normalized_text(path)
            if not content.strip():
                raise TutorialError(f"{source_path}: 正文为空")
        metadata = raw_node.get("metadata") or {}
        if not isinstance(metadata, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in metadata.items()):
            raise TutorialError(f"{source_id}: metadata 必须是字符串字典")
        tags = raw_node.get("tags") or []
        if not isinstance(tags, list) or not all(isinstance(item, str) for item in tags):
            raise TutorialError(f"{source_id}: tags 必须是字符串数组")
        nodes.append(SourceNode(
            source_id=source_id,
            kind=kind,
            title=title.strip(),
            source_path=source_path,
            content=content,
            source_sha256=sha256_text(content),
            parent_source_id=raw_node.get("parentSourceId"),
            summary=raw_node.get("summary"),
            sort_order=raw_node.get("sortOrder"),
            tags=tags,
            metadata=metadata,
        ))
    for node in nodes:
        if node.parent_source_id is not None:
            parent = next((candidate for candidate in nodes if candidate.source_id == node.parent_source_id), None)
            if parent is None or parent.kind != "folder":
                raise TutorialError(f"{node.source_id}: parentSourceId 不存在或不是目录")
    legacy_nodes = [
        node.source_id for node in nodes if node.source_id.startswith(LEGACY_SOURCE_PREFIXES)
    ]
    if legacy_nodes:
        raise TutorialError(f"manifest 仍包含旧版章节或实战节点: {', '.join(legacy_nodes)}")
    actual_folders = tuple(node.source_id for node in nodes if node.kind == "folder")
    if actual_folders != EXPECTED_STORY_FOLDERS:
        raise TutorialError(
            f"故事线目录必须按顺序为 {', '.join(EXPECTED_STORY_FOLDERS)}，当前为 {', '.join(actual_folders)}"
        )
    primary = manifest.get("primarySourceId")
    if primary not in source_ids or next(node for node in nodes if node.source_id == primary).kind != "document":
        raise TutorialError("primarySourceId 必须指向一个受管文档")
    story_nodes = [node for node in nodes if node.kind == "document" and node.source_id != primary]
    if not story_nodes:
        raise TutorialError("manifest 必须包含故事线实战文档")
    last_folder_order = -1.0
    for folder_id in EXPECTED_STORY_FOLDERS:
        folder = next(node for node in nodes if node.source_id == folder_id)
        if folder.sort_order is None or folder.sort_order <= last_folder_order:
            raise TutorialError(f"{folder_id}: 故事线目录 sortOrder 必须严格递增")
        last_folder_order = float(folder.sort_order)
        children = [node for node in story_nodes if node.parent_source_id == folder_id]
        if not children:
            raise TutorialError(f"{folder_id}: 故事线目录不能为空")
        child_orders = [float(child.sort_order) if child.sort_order is not None else -1.0 for child in children]
        if any(order < 0 for order in child_orders) or child_orders != sorted(child_orders) or len(set(child_orders)) != len(child_orders):
            raise TutorialError(f"{folder_id}: 目录内故事文档 sortOrder 必须非负、唯一且严格递增")
    orphan_docs = [node.source_id for node in story_nodes if node.parent_source_id not in EXPECTED_STORY_FOLDERS]
    if orphan_docs:
        raise TutorialError(f"存在未归入故事线目录的文档: {', '.join(orphan_docs)}")
    known_titles = {node.title for node in nodes if node.kind == "document"}
    for index, node in enumerate(story_nodes):
        next_title = story_nodes[index + 1].title if index + 1 < len(story_nodes) else None
        _validate_story(node, next_title, known_titles)
    image_references = [url for node in story_nodes for url in MARKDOWN_IMAGE_RE.findall(node.content)]
    unique_images = set(image_references)
    if len(unique_images) < MIN_UNIQUE_IMAGES:
        raise TutorialError(
            f"全书至少需要 {MIN_UNIQUE_IMAGES} 张不同操作截图，当前 {len(unique_images)} 张")
    if len(image_references) < MIN_EVIDENCE_REFERENCES:
        raise TutorialError(
            f"全书至少需要 {MIN_EVIDENCE_REFERENCES} 个操作证据引用，当前 {len(image_references)} 个")
    index_node = next(node for node in nodes if node.source_id == primary)
    if EMOJI_RE.search(index_node.content) or any(pattern.search(index_node.content) for pattern in IMAGE_PLACEHOLDERS):
        raise TutorialError("总目录包含 emoji 或未解析图片占位符")
    if SUSPECT_SECRET_RE.search(index_node.content) or SELF_REPORTED_TENANT_RE.search(index_node.content):
        raise TutorialError("总目录包含疑似密钥或请求自报 tenantId 示例")
    index_bad_links = find_unresolved_wikilinks(index_node.content, known_titles)
    if index_bad_links:
        raise TutorialError(f"总目录存在无法解析的跨篇双链: {', '.join(index_bad_links)}")
    index_legacy_refs = find_legacy_chapter_references(index_node.content)
    if index_legacy_refs:
        raise TutorialError(f"总目录存在遗留旧版章节引用: {', '.join(index_legacy_refs)}")
    raw_retired = manifest.get("retiredSourceIds") or []
    if not isinstance(raw_retired, list):
        raise TutorialError("manifest.retiredSourceIds 必须是字符串数组")
    retired_ids: list[str] = []
    seen_retired: set[str] = set()
    for retired_id in raw_retired:
        if not isinstance(retired_id, str) or not re.fullmatch(r"[a-z0-9][a-z0-9._-]{1,127}", retired_id):
            raise TutorialError(f"retiredSourceIds 含非法 sourceId: {retired_id!r}")
        if retired_id in source_ids:
            raise TutorialError(f"retiredSourceIds 与当前受管节点冲突: {retired_id}")
        if retired_id in seen_retired:
            raise TutorialError(f"retiredSourceIds 含重复项: {retired_id}")
        seen_retired.add(retired_id)
        retired_ids.append(retired_id)
    return TutorialSource(
        manifest_path=manifest_path,
        publisher=publisher,
        title=str(manifest.get("title") or "模型网关权威教程"),
        primary_source_id=primary,
        manifest_sha256=sha256_text(raw),
        nodes=nodes,
        category=str(manifest.get("category") or manifest.get("title") or "模型网关权威教程"),
        retired_source_ids=tuple(retired_ids),
    )


class HttpPublisherGateway:
    def __init__(self, base_url: str, key: str, timeout: int = 45):
        if not key:
            raise TutorialError("缺少最小权限发布 key")
        self.base_url = base_url.rstrip("/")
        self.key = key
        self.timeout = timeout

    def _request(self, method: str, path: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
        data = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8") if body is not None else None
        request = urllib.request.Request(self.base_url + path, data=data, method=method)
        request.add_header("Authorization", f"Bearer {self.key}")
        request.add_header("Content-Type", "application/json")
        request.add_header("Accept", "application/json")
        request.add_header("User-Agent", "llmgw-authoritative-tutorial-publisher/1")
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                payload = json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            message = exc.read().decode("utf-8", "replace")[:1000]
            if exc.code == 409:
                raise ApiConflict(f"{method} {path} 返回 409: {message}") from exc
            raise TutorialError(f"{method} {path} 返回 HTTP {exc.code}: {message}") from exc
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as exc:
            raise TutorialError(f"{method} {path} 请求失败: {exc}") from exc
        if not isinstance(payload, dict) or payload.get("success") is not True:
            raise TutorialError(f"{method} {path} 业务失败: {payload}")
        data_payload = payload.get("data")
        if not isinstance(data_payload, dict):
            raise TutorialError(f"{method} {path} 返回格式不正确")
        return data_payload

    def snapshot(self, store_id: str, publisher: str) -> dict[str, Any]:
        query = urllib.parse.urlencode({"publisher": publisher})
        return self._request("GET", f"{PUBLISHER_PATH}/stores/{urllib.parse.quote(store_id)}/snapshot?{query}")

    def put_node(self, store_id: str, source_id: str, body: dict[str, Any]) -> dict[str, Any]:
        return self._request("PUT", f"{PUBLISHER_PATH}/stores/{urllib.parse.quote(store_id)}/nodes/{urllib.parse.quote(source_id)}", body)

    def set_primary(self, store_id: str, body: dict[str, Any]) -> dict[str, Any]:
        return self._request("PUT", f"{PUBLISHER_PATH}/stores/{urllib.parse.quote(store_id)}/primary", body)

    def delete_created_node(self, store_id: str, source_id: str, query: dict[str, str]) -> dict[str, Any]:
        encoded = urllib.parse.urlencode(query)
        return self._request("DELETE", f"{PUBLISHER_PATH}/stores/{urllib.parse.quote(store_id)}/nodes/{urllib.parse.quote(source_id)}?{encoded}")

    def retire_node(self, store_id: str, source_id: str, body: dict[str, Any]) -> dict[str, Any]:
        return self._request("POST", f"{PUBLISHER_PATH}/stores/{urllib.parse.quote(store_id)}/nodes/{urllib.parse.quote(source_id)}/retire", body)

    def get_link_graph(self, store_id: str, publisher: str) -> dict[str, Any]:
        query = urllib.parse.urlencode({"publisher": publisher})
        return self._request(
            "GET",
            f"{PUBLISHER_PATH}/stores/{urllib.parse.quote(store_id)}/tutorial-link-graph?{query}",
        )

    def save_link_graph_draft(self, store_id: str, body: dict[str, Any]) -> dict[str, Any]:
        return self._request(
            "PUT",
            f"{PUBLISHER_PATH}/stores/{urllib.parse.quote(store_id)}/tutorial-link-graph/draft",
            body,
        )

    def publish_link_graph(self, store_id: str, body: dict[str, Any]) -> dict[str, Any]:
        return self._request(
            "POST",
            f"{PUBLISHER_PATH}/stores/{urllib.parse.quote(store_id)}/tutorial-link-graph/publish",
            body,
        )


def build_plan(source: TutorialSource, snapshot: dict[str, Any]) -> list[PlanItem]:
    if not snapshot.get("applyAllowed"):
        raise ApiConflict(f"远端快照不允许发布: {snapshot.get('conflicts')}")
    remote_nodes = snapshot.get("nodes")
    if not isinstance(remote_nodes, list):
        raise TutorialError("远端快照缺少 nodes")
    managed = {node.get("sourceId"): node for node in remote_nodes if node.get("managed")}
    expected_ids = {node.source_id for node in source.nodes}
    retired_set = set(source.retired_source_ids)
    unexpected = sorted(
        str(source_id)
        for source_id in managed
        if source_id not in expected_ids and source_id not in retired_set
    )
    if unexpected:
        raise ApiConflict(f"远端存在 manifest 未声明的受管节点: {', '.join(unexpected)}")
    plan: list[PlanItem] = []
    for node in source.nodes:
        remote = managed.get(node.source_id)
        if remote is None:
            plan.append(PlanItem(node, "create", None, None, "远端不存在"))
            continue
        remote_kind = "folder" if remote.get("isFolder") else "document"
        if remote_kind != node.kind:
            plan.append(PlanItem(node, "conflict", remote.get("updatedAt"), None, "节点类型不同"))
            continue
        current = remote.get("contentSha256")
        metadata = remote.get("metadata") if isinstance(remote.get("metadata"), dict) else {}
        last_applied = metadata.get("lastAppliedSha256")
        if current != node.source_sha256 and current != last_applied:
            plan.append(PlanItem(node, "conflict", remote.get("updatedAt"), last_applied, "远端正文被人工修改"))
        elif current == node.source_sha256:
            plan.append(PlanItem(node, "verify-noop", remote.get("updatedAt"), last_applied, "正文一致，由服务端核对标题和元数据"))
        else:
            plan.append(PlanItem(node, "update", remote.get("updatedAt"), last_applied, "远端仍是上次发布版本"))

    # 对显式声明退役的旧受管节点生成自底向上的退役计划（先文档后目录），并保留人工修改保护。
    id_to_parent = {node.get("id"): node.get("parentId") for node in remote_nodes if isinstance(node, dict)}

    def _node_depth(entry: dict[str, Any]) -> int:
        depth = 0
        seen: set[str] = set()
        cursor = entry.get("parentId")
        while cursor and cursor not in seen:
            seen.add(str(cursor))
            depth += 1
            cursor = id_to_parent.get(cursor)
        return depth

    retired_remotes = [
        (source_id, managed[source_id])
        for source_id in source.retired_source_ids
        if source_id in managed
    ]
    retired_remotes.sort(
        key=lambda pair: (1 if pair[1].get("isFolder") else 0, -_node_depth(pair[1]), pair[0])
    )
    primary_entry_id = snapshot.get("store", {}).get("primaryEntryId")
    retired_node_ids = {remote.get("id") for _, remote in retired_remotes}
    for source_id, remote in retired_remotes:
        metadata = remote.get("metadata") if isinstance(remote.get("metadata"), dict) else {}
        current = remote.get("contentSha256")
        last_applied = metadata.get("lastAppliedSha256")
        source_sha = metadata.get("sourceSha256")
        synthetic = SourceNode(
            source_id=source_id,
            kind="folder" if remote.get("isFolder") else "document",
            title=str(remote.get("title") or source_id),
            source_path=str(metadata.get("sourcePath") or source_id),
            content="",
            source_sha256=str(current or ""),
            parent_source_id=None,
            summary=None,
            sort_order=None,
            tags=[],
            metadata={},
        )
        non_retired_children = [
            child
            for child in remote_nodes
            if isinstance(child, dict)
            and child.get("parentId") == remote.get("id")
            and child.get("id") not in retired_node_ids
        ]
        if not current or not last_applied or current != last_applied or source_sha != current:
            plan.append(PlanItem(
                synthetic,
                "conflict",
                remote.get("updatedAt"),
                last_applied,
                "待退役旧节点已被人工修改或 hash 不一致",
                expected_sha256=current,
                expected_metadata_sha256=remote.get("metadataSha256"),
            ))
        elif primary_entry_id and remote.get("id") == primary_entry_id and source_id != source.primary_source_id:
            plan.append(PlanItem(
                synthetic,
                "conflict",
                remote.get("updatedAt"),
                last_applied,
                "待退役旧节点仍是知识库主文档",
                expected_sha256=current,
                expected_metadata_sha256=remote.get("metadataSha256"),
            ))
        elif remote.get("hasComments") or remote.get("hasRuns"):
            plan.append(PlanItem(
                synthetic,
                "conflict",
                remote.get("updatedAt"),
                last_applied,
                "待退役旧节点存在人工评论或 Agent 运行记录",
                expected_sha256=current,
                expected_metadata_sha256=remote.get("metadataSha256"),
            ))
        elif non_retired_children:
            plan.append(PlanItem(
                synthetic,
                "conflict",
                remote.get("updatedAt"),
                last_applied,
                "待退役旧目录仍包含未退役子节点",
                expected_sha256=current,
                expected_metadata_sha256=remote.get("metadataSha256"),
            ))
        else:
            plan.append(PlanItem(
                synthetic,
                "retire",
                remote.get("updatedAt"),
                last_applied,
                "旧版教程节点已声明退役",
                expected_sha256=current,
                expected_metadata_sha256=remote.get("metadataSha256"),
            ))
    return plan


def _source_revision() -> str:
    explicit = os.environ.get("TUTORIAL_SOURCE_REVISION")
    if explicit:
        return explicit[:128]
    try:
        return subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=ROOT, text=True, stderr=subprocess.DEVNULL, timeout=5
        ).strip()[:128]
    except (OSError, subprocess.SubprocessError):
        return "working-tree"


def _request_body(source: TutorialSource, item: PlanItem, run_id: str, revision: str) -> dict[str, Any]:
    node = item.node
    return {
        "publisher": source.publisher,
        "runId": run_id,
        "kind": node.kind,
        "title": node.title,
        "summary": node.summary,
        "parentSourceId": node.parent_source_id,
        "sourcePath": node.source_path,
        "sourceSha256": node.source_sha256,
        "manifestSha256": source.manifest_sha256,
        "sourceRevision": revision,
        "lastAppliedSha256": item.last_applied_sha256,
        "expectedUpdatedAt": item.expected_updated_at,
        "contentType": "text/markdown",
        "content": node.content,
        "tags": node.tags,
        "category": source.category,
        "sortOrder": node.sort_order,
        "metadata": node.metadata,
    }


def _rollback_created(gateway: PublisherGateway, store_id: str, source: TutorialSource, run_id: str) -> list[str]:
    snapshot = gateway.snapshot(store_id, source.publisher)
    managed = {node.get("sourceId"): node for node in snapshot.get("nodes", []) if node.get("managed")}
    rolled_back: list[str] = []
    errors: list[str] = []
    for node in reversed(source.nodes):
        remote = managed.get(node.source_id)
        metadata = remote.get("metadata", {}) if isinstance(remote, dict) else {}
        if not remote or metadata.get("createdByRunId") != run_id or metadata.get("lastAppliedRunId") != run_id:
            continue
        try:
            gateway.delete_created_node(store_id, node.source_id, {
                "publisher": source.publisher,
                "runId": run_id,
                "expectedUpdatedAt": str(remote["updatedAt"]),
                "expectedSha256": str(remote["contentSha256"]),
                "expectedMetadataSha256": str(remote["metadataSha256"]),
            })
            rolled_back.append(node.source_id)
        except TutorialError as exc:
            errors.append(f"{node.source_id}: {exc}")
    if errors:
        raise TutorialError("发布失败，且安全回滚未完全结束: " + "; ".join(errors))
    return rolled_back


def _restore_updated(
    gateway: PublisherGateway,
    store_id: str,
    source: TutorialSource,
    initial_snapshot: dict[str, Any],
    updated_source_ids: set[str],
    run_id: str,
) -> list[str]:
    current_snapshot = gateway.snapshot(store_id, source.publisher)
    before = {node.get("sourceId"): node for node in initial_snapshot.get("nodes", []) if node.get("managed")}
    current = {node.get("sourceId"): node for node in current_snapshot.get("nodes", []) if node.get("managed")}
    committed_source_ids = {
        source_id
        for source_id, node in current.items()
        if source_id in before
        and isinstance(node.get("metadata"), dict)
        and node["metadata"].get("lastAppliedRunId") == run_id
    }
    restore_source_ids = updated_source_ids | committed_source_ids
    if not restore_source_ids:
        return []
    before_id_to_source = {node.get("id"): source_id for source_id, node in before.items()}
    restored: list[str] = []
    rollback_run_id = f"rollback-{uuid.uuid4().hex[:16]}"
    reserved = {
        "publisher", "publisherSchema", "sourceId", "sourcePath", "sourceSha256",
        "manifestSha256", "sourceRevision", "kind", "lastAppliedSha256",
        "createdByRunId", "lastAppliedRunId", "derivedState",
    }
    for source_node in source.nodes:
        source_id = source_node.source_id
        if source_id not in restore_source_ids:
            continue
        previous = before.get(source_id)
        remote = current.get(source_id)
        if not isinstance(previous, dict) or not isinstance(remote, dict):
            raise TutorialError(f"{source_id}: 发布失败后无法读取待恢复节点")
        metadata = previous.get("metadata") if isinstance(previous.get("metadata"), dict) else {}
        remote_metadata = remote.get("metadata") if isinstance(remote.get("metadata"), dict) else {}
        if remote_metadata.get("lastAppliedRunId") != run_id:
            raise TutorialError(f"{source_id}: 待恢复节点已被其他发布批次接管")
        gateway.put_node(store_id, source_id, {
            "publisher": source.publisher,
            "runId": rollback_run_id,
            "kind": "folder" if previous.get("isFolder") else "document",
            "title": previous.get("title"),
            "summary": previous.get("summary"),
            "parentSourceId": before_id_to_source.get(previous.get("parentId")),
            "sourcePath": metadata.get("sourcePath", source_node.source_path),
            "sourceSha256": previous.get("contentSha256"),
            "manifestSha256": metadata.get("manifestSha256", source.manifest_sha256),
            "sourceRevision": metadata.get("sourceRevision", "rollback"),
            "lastAppliedSha256": remote_metadata.get("lastAppliedSha256"),
            "expectedUpdatedAt": remote.get("updatedAt"),
            "contentType": previous.get("contentType") or "text/markdown",
            "content": previous.get("content") or "",
            "tags": previous.get("tags") or [],
            "category": previous.get("category"),
            "sortOrder": previous.get("sortOrder"),
            "metadata": {key: value for key, value in metadata.items() if key not in reserved},
        })
        restored.append(source_id)
        current_snapshot = gateway.snapshot(store_id, source.publisher)
        current = {node.get("sourceId"): node for node in current_snapshot.get("nodes", []) if node.get("managed")}
    return restored


def _graph_core(graph: dict[str, Any]) -> dict[str, Any]:
    keys = ("schemaVersion", "sourceRevision", "manifestSha256", "verifiedAtCommit", "generator", "generatedAt", "surfaces")
    return {key: graph.get(key) for key in keys}


def _snapshot_source_revision(snapshot: dict[str, Any], source: TutorialSource) -> str:
    expected_ids = {node.source_id for node in source.nodes}
    revisions = {
        str(node.get("metadata", {}).get("sourceRevision"))
        for node in snapshot.get("nodes", [])
        if node.get("managed") and node.get("sourceId") in expected_ids
        and isinstance(node.get("metadata"), dict) and node.get("metadata", {}).get("sourceRevision")
    }
    if len(revisions) != 1:
        raise ApiConflict("远端教程节点的 sourceRevision 不一致，不能单独生成图谱草稿")
    return next(iter(revisions))


def build_link_graph_revision(
    source: TutorialSource,
    source_revision: str,
    maintenance_map_path: Path = DEFAULT_MAINTENANCE_MAP,
    evidence_map_path: Path = DEFAULT_EVIDENCE_MAP,
) -> dict[str, Any]:
    """把 Git 中的维护输入转换成 MAP 运行时图谱，不把策略文件本身当作远端 SSOT。"""
    try:
        mapping = json.loads(maintenance_map_path.read_text(encoding="utf-8"))
        evidence = json.loads(evidence_map_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise TutorialError(f"无法读取教程双链输入: {exc}") from exc
    if mapping.get("schemaVersion") != 2 or evidence.get("schemaVersion") != 2:
        raise TutorialError("教程双链与证据输入必须使用 schemaVersion 2")
    surfaces = mapping.get("surfaces")
    if not isinstance(surfaces, list) or not surfaces:
        raise TutorialError("教程双链输入缺少 surfaces")
    clean_surfaces = []
    for surface in surfaces:
        if not isinstance(surface, dict):
            raise TutorialError("教程双链 surface 必须是对象")
        clean_surfaces.append({
            "id": surface.get("id"),
            "label": surface.get("label"),
            "routes": surface.get("routes", []),
            "pagePath": surface.get("pagePath"),
            "changeSources": surface.get("changeSources", []),
            "tutorialSourceIds": surface.get("tutorialSourceIds", []),
            "tutorialLinks": surface.get("tutorialLinks", []),
            "anchors": surface.get("anchors", []),
        })
    verified_commit = evidence.get("verifiedAtCommit")
    generated_at = evidence.get("verifiedAt")
    if not isinstance(verified_commit, str) or not verified_commit:
        raise TutorialError("evidence-map 缺少 verifiedAtCommit")
    if not isinstance(generated_at, str) or not generated_at:
        raise TutorialError("evidence-map 缺少 verifiedAt")
    return {
        "schemaVersion": 2,
        "sourceRevision": source_revision,
        "manifestSha256": source.manifest_sha256,
        "verifiedAtCommit": verified_commit,
        "generator": GRAPH_GENERATOR,
        "generatedAt": generated_at,
        "surfaces": clean_surfaces,
    }


def sync_link_graph(
    gateway: PublisherGateway,
    store_id: str,
    source: TutorialSource,
    source_revision: str,
) -> dict[str, Any]:
    staged = stage_link_graph(gateway, store_id, source, source_revision)
    draft_sha = staged["graphSha256"]
    published_sha = staged.get("publishedSha256")
    if draft_sha == published_sha:
        return {"action": "noop", "graphSha256": draft_sha}
    try:
        published = gateway.publish_link_graph(store_id, {
            "publisher": source.publisher,
            "expectedDraftSha256": draft_sha,
            "expectedPublishedSha256": published_sha,
        })
    except TutorialError as publish_error:
        try:
            reconciled = gateway.get_link_graph(store_id, source.publisher)
        except TutorialError:
            raise publish_error
        reconciled_published = reconciled.get("published") if isinstance(reconciled.get("published"), dict) else {}
        if reconciled_published.get("graphSha256") != draft_sha:
            raise publish_error
        return {"action": "published", "graphSha256": draft_sha, "reconciled": True}
    published_revision = published.get("published") if isinstance(published.get("published"), dict) else {}
    if published_revision.get("graphSha256") != draft_sha:
        raise TutorialError("图谱发布后 SHA256 读回不一致")
    return {"action": "published", "graphSha256": draft_sha}


def stage_link_graph(
    gateway: PublisherGateway,
    store_id: str,
    source: TutorialSource,
    source_revision: str,
) -> dict[str, Any]:
    current = gateway.get_link_graph(store_id, source.publisher)
    current_draft = current.get("draft") if isinstance(current.get("draft"), dict) else {}
    current_published = current.get("published") if isinstance(current.get("published"), dict) else {}
    target = build_link_graph_revision(source, source_revision)
    draft_sha = current_draft.get("graphSha256")
    published_sha = current_published.get("graphSha256")
    if draft_sha and draft_sha != published_sha:
        if _graph_core(current_draft) == _graph_core(target):
            return {"action": "drafted", "graphSha256": draft_sha, "publishedSha256": published_sha}
        if current_draft.get("generator") != GRAPH_GENERATOR:
            raise ApiConflict("远端存在未发布的人工图谱草稿，自动发布器拒绝覆盖")
    saved = gateway.save_link_graph_draft(store_id, {
        "publisher": source.publisher,
        "expectedDraftSha256": draft_sha,
        "graph": target,
    })
    saved_draft = saved.get("draft") if isinstance(saved.get("draft"), dict) else {}
    draft_sha = saved_draft.get("graphSha256")
    if not isinstance(draft_sha, str) or not draft_sha:
        raise TutorialError("保存图谱草稿后没有返回 graphSha256")
    return {
        "action": "noop" if draft_sha == published_sha else "drafted",
        "graphSha256": draft_sha,
        "publishedSha256": published_sha,
    }


def _set_primary_with_reconcile(
    gateway: PublisherGateway,
    store_id: str,
    source: TutorialSource,
) -> dict[str, Any]:
    last_error: TutorialError | None = None
    for attempt in range(2):
        snapshot = gateway.snapshot(store_id, source.publisher)
        primary_remote = next(
            (
                node for node in snapshot.get("nodes", [])
                if node.get("sourceId") == source.primary_source_id and node.get("managed")
            ),
            None,
        )
        if primary_remote is None:
            raise TutorialError("设置主文档前找不到受管目标节点")
        if snapshot.get("store", {}).get("primaryEntryId") == primary_remote.get("id"):
            return {"action": "reconciled" if last_error else "noop", "attempts": attempt}
        try:
            gateway.set_primary(store_id, {
                "publisher": source.publisher,
                "sourceId": source.primary_source_id,
                "expectedStoreUpdatedAt": snapshot["store"]["updatedAt"],
            })
        except TutorialError as exc:
            last_error = exc
        verified = gateway.snapshot(store_id, source.publisher)
        verified_primary = next(
            (
                node for node in verified.get("nodes", [])
                if node.get("sourceId") == source.primary_source_id and node.get("managed")
            ),
            None,
        )
        if verified_primary is not None and verified.get("store", {}).get("primaryEntryId") == verified_primary.get("id"):
            return {"action": "reconciled" if last_error else "updated", "attempts": attempt + 1}
    raise TutorialError("主文档设置在重试与回读后仍未完成，发布结果需要修复") from last_error


def apply_plan(gateway: PublisherGateway, store_id: str, source: TutorialSource, plan: list[PlanItem]) -> dict[str, Any]:
    conflicts = [item for item in plan if item.action == "conflict"]
    if conflicts:
        details = ", ".join(f"{item.node.source_id}({item.reason})" for item in conflicts)
        raise ApiConflict(f"发布计划包含冲突: {details}")
    active_items = [item for item in plan if item.action != "retire"]
    retire_items = [item for item in plan if item.action == "retire"]
    run_id = f"run-{dt.datetime.now(dt.timezone.utc).strftime('%Y%m%d%H%M%S')}-{uuid.uuid4().hex[:8]}"
    revision = _source_revision()
    actions: list[dict[str, str]] = []
    initial_snapshot = gateway.snapshot(store_id, source.publisher)
    updated_source_ids: set[str] = set()
    retired_source_ids: list[str] = []
    retire_attempted = False
    try:
        for item in active_items:
            result = gateway.put_node(store_id, item.node.source_id, _request_body(source, item, run_id, revision))
            action = str(result.get("action") or "unknown")
            actions.append({"sourceId": item.node.source_id, "action": action})
            if action == "updated":
                updated_source_ids.add(item.node.source_id)
            if action not in ("created", "updated", "noop"):
                raise TutorialError(f"{item.node.source_id}: 服务端返回未知 action {action}")
        final_snapshot = gateway.snapshot(store_id, source.publisher)
        primary_remote = next(
            (node for node in final_snapshot.get("nodes", []) if node.get("sourceId") == source.primary_source_id and node.get("managed")),
            None,
        )
        if primary_remote is None:
            raise TutorialError("发布后找不到主文档")
        primary_changed = final_snapshot.get("store", {}).get("primaryEntryId") != primary_remote.get("id")
        verified = gateway.snapshot(store_id, source.publisher)
        expected = {node.source_id: node.source_sha256 for node in source.nodes}
        actual = {
            node.get("sourceId"): node.get("contentSha256")
            for node in verified.get("nodes", [])
            if node.get("managed")
        }
        mismatches = sorted(source_id for source_id, value in expected.items() if actual.get(source_id) != value)
        if mismatches:
            raise TutorialError(f"发布后 SHA256 不一致: {', '.join(mismatches)}")
        for item in retire_items:
            retire_attempted = True
            retire_result = gateway.retire_node(store_id, item.node.source_id, {
                "publisher": source.publisher,
                "runId": run_id,
                "expectedUpdatedAt": item.expected_updated_at,
                "expectedSha256": item.expected_sha256,
                "expectedMetadataSha256": item.expected_metadata_sha256,
                "expectedLastAppliedSha256": item.last_applied_sha256,
            })
            retire_action = str(retire_result.get("action") or "unknown")
            if retire_action != "retired":
                raise TutorialError(f"{item.node.source_id}: 退役返回未知 action {retire_action}")
            retired_source_ids.append(item.node.source_id)
            actions.append({"sourceId": item.node.source_id, "action": "retired"})
        link_graph = sync_link_graph(gateway, store_id, source, revision)
    except Exception as exc:
        if retire_attempted:
            # 只要发起过退役请求（包括首个退役响应丢失/超时），不得回滚删除新节点，避免新旧两空；
            # 先读回快照核对真实退役进度，便于运维直接排除阻塞后幂等重跑 apply 收口。
            try:
                reconciled = gateway.snapshot(store_id, source.publisher)
            except TutorialError as recon_exc:
                raise TutorialError(
                    f"迁移退役状态未知（响应丢失且复核快照失败，新节点已保留）: {exc}; 复核错误={recon_exc}"
                ) from exc
            remaining_managed = {
                node.get("sourceId")
                for node in reconciled.get("nodes", [])
                if isinstance(node, dict) and node.get("managed")
            }
            observed_retired = [
                item.node.source_id
                for item in retire_items
                if item.node.source_id not in remaining_managed
            ]
            remaining = [
                item.node.source_id
                for item in retire_items
                if item.node.source_id in remaining_managed
            ]
            raise TutorialError(
                f"迁移退役中断（图谱未发布，新节点已保留以便重跑 apply 收口）: {exc}; "
                f"已退役={len(observed_retired)} 个; 待处理={', '.join(remaining) or '无'}"
            ) from exc
        rollback_errors: list[str] = []
        try:
            _restore_updated(gateway, store_id, source, initial_snapshot, updated_source_ids, run_id)
        except TutorialError as rollback_exc:
            rollback_errors.append(str(rollback_exc))
        try:
            _rollback_created(gateway, store_id, source, run_id)
        except TutorialError as rollback_exc:
            rollback_errors.append(str(rollback_exc))
        if rollback_errors:
            raise TutorialError("发布失败，且一致性恢复未完全结束: " + "; ".join(rollback_errors)) from exc
        raise
    primary_result = (
        _set_primary_with_reconcile(gateway, store_id, source)
        if primary_changed
        else {"action": "noop", "attempts": 0}
    )
    return {
        "runId": run_id,
        "actions": actions,
        "counts": {
            name: sum(1 for item in actions if item["action"] == name)
            for name in ("created", "updated", "noop", "retired")
        },
        "primaryChanged": primary_changed,
        "primary": primary_result,
        "snapshotSha256": verified.get("snapshotSha256"),
        "linkGraph": link_graph,
    }


def plan_as_dict(plan: list[PlanItem]) -> list[dict[str, Any]]:
    return [
        {
            "sourceId": item.node.source_id,
            "title": item.node.title,
            "action": item.action,
            "reason": item.reason,
            "sourceSha256": item.node.source_sha256,
        }
        for item in plan
    ]


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="校验并发布模型网关权威教程")
    parser.add_argument("command", choices=("check", "plan", "apply", "graph-draft"))
    parser.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST)
    parser.add_argument("--base-url", default=os.environ.get("MAP_BASE_URL", ""))
    parser.add_argument("--store-id", default=os.environ.get("MAP_TUTORIAL_STORE_ID"))
    parser.add_argument("--key-env", default="MAP_DOC_STORE_KEY")
    parser.add_argument("--json", action="store_true")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    try:
        if args.command in ("plan", "apply") and not args.base_url.strip():
            raise TutorialError("plan/apply 必须通过 MAP_BASE_URL 或 --base-url 指定部署入口")
        source = load_and_validate(args.manifest)
        if args.command == "check":
            story_count = sum(
                1 for node in source.nodes if node.kind == "document" and node.source_id != source.primary_source_id
            )
            result: dict[str, Any] = {
                "status": "ok",
                "title": source.title,
                "publisher": source.publisher,
                "storyFolderCount": sum(1 for node in source.nodes if node.kind == "folder"),
                "storyCount": story_count,
                "nodeCount": len(source.nodes),
                "manifestSha256": source.manifest_sha256,
                "unresolvedImagePlaceholders": 0,
            }
        else:
            if not args.store_id:
                raise TutorialError("plan/apply 必须提供 --store-id 或 MAP_TUTORIAL_STORE_ID")
            gateway = HttpPublisherGateway(args.base_url, os.environ.get(args.key_env, ""))
            if args.command == "graph-draft":
                snapshot = gateway.snapshot(args.store_id, source.publisher)
                result = {
                    "status": "ok",
                    "storeId": args.store_id,
                    "linkGraph": stage_link_graph(
                        gateway,
                        args.store_id,
                        source,
                        _snapshot_source_revision(snapshot, source),
                    ),
                }
            else:
                snapshot = gateway.snapshot(args.store_id, source.publisher)
                plan = build_plan(source, snapshot)
                result = {"status": "ok", "storeId": args.store_id, "plan": plan_as_dict(plan)}
            if args.command == "apply":
                result["apply"] = apply_plan(gateway, args.store_id, source, plan)
        if args.json:
            print(json.dumps(result, ensure_ascii=False, indent=2))
        elif args.command == "check":
            print(f"检查通过: {result['storyFolderCount']} 条故事线, {result['storyCount']} 篇实战, {result['nodeCount']} 个受管节点, 图片占位符 0")
        elif args.command == "plan":
            counts = {name: sum(1 for item in result["plan"] if item["action"] == name) for name in ("create", "update", "verify-noop", "retire", "conflict")}
            print("发布计划: " + ", ".join(f"{name}={count}" for name, count in counts.items()))
        elif args.command == "apply":
            counts = result["apply"]["counts"]
            print("发布完成: " + ", ".join(f"{name}={counts[name]}" for name in ("created", "updated", "noop", "retired")))
        else:
            print(f"图谱草稿: {result['linkGraph']['action']}, SHA256={result['linkGraph']['graphSha256']}")
        return 0
    except TutorialError as exc:
        print(f"失败: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
