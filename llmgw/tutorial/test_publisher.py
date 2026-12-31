from __future__ import annotations

import copy
import dataclasses
import hashlib
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import publisher


class MemoryGateway:
    def __init__(self, fail_after: int | None = None, fail_graph_publish: bool = False):
        self.nodes: dict[str, dict] = {}
        self.foreign = {
            "id": "foreign-1",
            "parentId": None,
            "isFolder": False,
            "title": "人工保留内容",
            "metadata": {"owner": "human"},
            "metadataSha256": "foreign-metadata",
            "contentSha256": publisher.sha256_text("人工正文"),
            "content": None,
            "managed": False,
            "updatedAt": "2026-01-01T00:00:00Z",
        }
        self.primary_entry_id = None
        self.store_updated_at = 1
        self.put_count = 0
        self.fail_after = fail_after
        self.fail_graph_publish = fail_graph_publish
        self.lose_graph_publish_response = False
        self.lose_put_response_for: set[str] = set()
        self.fail_primary_before_commit = False
        self.lose_primary_response_after_commit = False
        self.commented_nodes: set[str] = set()
        self.run_nodes: set[str] = set()
        self.lose_retire_response_for: set[str] = set()
        self.link_graph: dict = {"exists": False, "draft": None, "published": None, "history": []}

    def snapshot(self, store_id: str, managed_publisher: str) -> dict:
        nodes = [copy.deepcopy(self.foreign)]
        for source_id, item in self.nodes.items():
            copied = copy.deepcopy(item)
            copied["hasComments"] = source_id in self.commented_nodes
            copied["hasRuns"] = source_id in self.run_nodes
            nodes.append(copied)
        return {
            "store": {
                "id": store_id,
                "name": "隔离测试库",
                "primaryEntryId": self.primary_entry_id,
                "updatedAt": self.store_updated_at,
            },
            "publisher": managed_publisher,
            "snapshotSha256": hashlib.sha256(str(nodes).encode()).hexdigest(),
            "applyAllowed": True,
            "conflicts": {},
            "nodes": nodes,
        }

    def put_node(self, store_id: str, source_id: str, body: dict) -> dict:
        self.put_count += 1
        if self.fail_after is not None and self.put_count > self.fail_after:
            self.fail_after = None
            raise publisher.TutorialError("注入的中途失败")
        existing = self.nodes.get(source_id)
        if existing is not None and existing["updatedAt"] != body.get("expectedUpdatedAt"):
            raise publisher.ApiConflict("expectedUpdatedAt 不匹配")
        parent_id = self.nodes[body["parentSourceId"]]["id"] if body.get("parentSourceId") else None
        if (
            existing is not None
            and existing["contentSha256"] == body["sourceSha256"]
            and existing["parentId"] == parent_id
        ):
            existing["metadata"]["lastAppliedRunId"] = body["runId"]
            return {"action": "noop", "nodeId": existing["id"], "updatedAt": existing["updatedAt"]}
        action = "created" if existing is None else "updated"
        created_by = body["runId"] if existing is None else existing["metadata"]["createdByRunId"]
        self.store_updated_at += 1
        metadata = {
            "publisher": body["publisher"],
            "sourceId": source_id,
            "sourcePath": body["sourcePath"],
            "sourceSha256": body["sourceSha256"],
            "manifestSha256": body["manifestSha256"],
            "sourceRevision": body["sourceRevision"],
            "kind": body["kind"],
            "lastAppliedSha256": body["sourceSha256"],
            "createdByRunId": created_by,
            "lastAppliedRunId": body["runId"],
        }
        if body.get("replaceCustomMetadata"):
            metadata.update(body.get("metadata") or {})
        else:
            metadata.update(existing.get("metadata", {}) if existing else {})
            metadata.update(body.get("metadata") or {})
            metadata.update({
                "publisher": body["publisher"],
                "sourceId": source_id,
                "sourcePath": body["sourcePath"],
                "sourceSha256": body["sourceSha256"],
                "manifestSha256": body["manifestSha256"],
                "sourceRevision": body["sourceRevision"],
                "kind": body["kind"],
                "lastAppliedSha256": body["sourceSha256"],
                "createdByRunId": created_by,
                "lastAppliedRunId": body["runId"],
            })
        metadata_sha = publisher.sha256_text("\n".join(f"{key}:{metadata[key]}" for key in sorted(metadata)))
        self.nodes[source_id] = {
            "id": f"node-{source_id}",
            "parentId": parent_id,
            "isFolder": body["kind"] == "folder",
            "title": body["title"],
            "summary": body.get("summary"),
            "contentType": body.get("contentType"),
            "tags": body.get("tags") or [],
            "category": body.get("category"),
            "sortOrder": body.get("sortOrder"),
            "metadata": metadata,
            "metadataSha256": metadata_sha,
            "contentSha256": body["sourceSha256"],
            "content": body["content"],
            "managed": True,
            "sourceId": source_id,
            "updatedAt": self.store_updated_at,
        }
        if source_id in self.lose_put_response_for:
            self.lose_put_response_for.remove(source_id)
            raise publisher.TutorialError("注入的节点响应丢失")
        return {"action": action, "nodeId": f"node-{source_id}", "updatedAt": self.store_updated_at}

    def set_primary(self, store_id: str, body: dict) -> dict:
        if self.fail_primary_before_commit:
            self.fail_primary_before_commit = False
            raise publisher.ApiConflict("注入的主文档写入前失败")
        if self.store_updated_at != body["expectedStoreUpdatedAt"]:
            raise publisher.ApiConflict("store CAS 不匹配")
        self.primary_entry_id = self.nodes[body["sourceId"]]["id"]
        self.store_updated_at += 1
        if self.lose_primary_response_after_commit:
            self.lose_primary_response_after_commit = False
            raise publisher.TutorialError("注入的主文档响应丢失")
        return {"primaryEntryId": self.primary_entry_id, "updatedAt": self.store_updated_at}

    def delete_created_node(self, store_id: str, source_id: str, query: dict[str, str]) -> dict:
        node = self.nodes[source_id]
        if node["metadata"]["createdByRunId"] != query["runId"]:
            raise publisher.ApiConflict("不是本批次创建")
        if any(item.get("parentId") == node["id"] for item in self.nodes.values()):
            raise publisher.ApiConflict("节点仍有子项")
        del self.nodes[source_id]
        self.store_updated_at += 1
        return {"action": "deleted"}

    def retire_node(self, store_id: str, source_id: str, body: dict) -> dict:
        node = self.nodes[source_id]
        if self.primary_entry_id == node["id"]:
            raise publisher.ApiConflict("仍是主文档")
        if node["updatedAt"] != body["expectedUpdatedAt"]:
            raise publisher.ApiConflict("expectedUpdatedAt 不匹配")
        if any(item.get("parentId") == node["id"] for item in self.nodes.values()):
            raise publisher.ApiConflict("节点仍有子项")
        if source_id in self.commented_nodes:
            raise publisher.ApiConflict("节点已有人工评论，拒绝退役删除")
        metadata = node["metadata"]
        if node["metadataSha256"] != body["expectedMetadataSha256"]:
            raise publisher.ApiConflict("metadataSha256 不匹配")
        if (
            node["contentSha256"] != body["expectedSha256"]
            or metadata.get("sourceSha256") != node["contentSha256"]
            or metadata.get("lastAppliedSha256") != node["contentSha256"]
            or metadata.get("lastAppliedSha256") != body["expectedLastAppliedSha256"]
        ):
            raise publisher.ApiConflict("待退役旧节点被人工修改")
        del self.nodes[source_id]
        self.store_updated_at += 1
        if source_id in self.lose_retire_response_for:
            self.lose_retire_response_for.remove(source_id)
            raise publisher.TutorialError("注入的退役响应丢失")
        return {"action": "retired", "nodeId": node["id"], "sourceId": source_id}

    def get_link_graph(self, store_id: str, managed_publisher: str) -> dict:
        return copy.deepcopy(self.link_graph)

    def save_link_graph_draft(self, store_id: str, body: dict) -> dict:
        current_draft = self.link_graph.get("draft") or {}
        if current_draft.get("graphSha256") != body.get("expectedDraftSha256"):
            raise publisher.ApiConflict("草稿 SHA 不匹配")
        graph = copy.deepcopy(body["graph"])
        graph["graphSha256"] = hashlib.sha256(
            json.dumps(graph, ensure_ascii=False, sort_keys=True).encode("utf-8")
        ).hexdigest()
        self.link_graph.update({"exists": True, "draft": graph})
        return copy.deepcopy(self.link_graph)

    def publish_link_graph(self, store_id: str, body: dict) -> dict:
        if self.fail_graph_publish:
            self.fail_graph_publish = False
            raise publisher.TutorialError("注入的图谱发布失败")
        draft = self.link_graph.get("draft") or {}
        published = self.link_graph.get("published") or {}
        if draft.get("graphSha256") != body.get("expectedDraftSha256"):
            raise publisher.ApiConflict("草稿 SHA 不匹配")
        if published.get("graphSha256") != body.get("expectedPublishedSha256"):
            raise publisher.ApiConflict("已发布 SHA 不匹配")
        self.link_graph["published"] = copy.deepcopy(draft)
        self.link_graph["history"].append({"graphSha256": draft["graphSha256"]})
        if self.lose_graph_publish_response:
            self.lose_graph_publish_response = False
            raise publisher.TutorialError("注入的图谱发布响应丢失")
        return copy.deepcopy(self.link_graph)


class TutorialPublisherTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.source = publisher.load_and_validate(Path(__file__).with_name("manifest.json"))

    def test_manifest_has_five_story_folders_and_sixteen_ordered_stories(self):
        folders = tuple(node.source_id for node in self.source.nodes if node.kind == "folder")
        self.assertEqual(publisher.EXPECTED_STORY_FOLDERS, folders)
        stories = [
            node for node in self.source.nodes
            if node.kind == "document" and node.source_id != self.source.primary_source_id
        ]
        self.assertEqual(16, len(stories))
        self.assertFalse(any(node.source_id.startswith(publisher.LEGACY_SOURCE_PREFIXES) for node in self.source.nodes))

    def test_story_folders_match_expected_counts_and_strict_sort_order(self):
        expected_counts = {
            "story-init": 4,
            "story-daily": 4,
            "story-incident": 3,
            "story-team-prod": 3,
            "story-reference": 2,
        }
        for folder_id, expected_count in expected_counts.items():
            children = [node for node in self.source.nodes if node.parent_source_id == folder_id]
            self.assertEqual(expected_count, len(children), folder_id)
            orders = [node.sort_order for node in children]
            self.assertEqual(sorted(orders), orders, folder_id)
            self.assertEqual(len(set(orders)), len(orders), folder_id)

    def test_visual_density_has_no_zero_image_story(self):
        stories = [
            node for node in self.source.nodes
            if node.kind == "document" and node.source_id != self.source.primary_source_id
        ]
        counts = [len(publisher.MARKDOWN_IMAGE_RE.findall(node.content)) for node in stories]
        urls = [url for node in stories for url in publisher.MARKDOWN_IMAGE_RE.findall(node.content)]
        self.assertTrue(all(count >= publisher.MIN_IMAGES_PER_CHAPTER for count in counts))
        self.assertGreaterEqual(len(set(urls)), publisher.MIN_UNIQUE_IMAGES)
        self.assertGreaterEqual(len(urls), publisher.MIN_EVIDENCE_REFERENCES)

    def test_publisher_thresholds_come_from_evidence_ssot(self):
        evidence = json.loads(Path(__file__).with_name("evidence-map.json").read_text(encoding="utf-8"))

        self.assertEqual(evidence["minimumImagesPerChapter"], publisher.MIN_IMAGES_PER_CHAPTER)
        self.assertEqual(evidence["minimumUniqueImages"], publisher.MIN_UNIQUE_IMAGES)
        self.assertEqual(evidence["minimumEvidenceReferences"], publisher.MIN_EVIDENCE_REFERENCES)

    def test_every_numbered_step_has_an_inline_image(self):
        stories = [
            node for node in self.source.nodes
            if node.kind == "document" and node.source_id != self.source.primary_source_id
        ]
        for story in stories:
            doing = story.content.split("## 跟我一步步做\n", 1)[1].split("## 怎么证明做好了\n", 1)[0]
            steps = list(publisher.NUMBERED_STEP_RE.finditer(doing))
            self.assertTrue(steps, story.source_path)
            for index, step in enumerate(steps):
                end = steps[index + 1].start() if index + 1 < len(steps) else len(doing)
                self.assertIsNotNone(
                    publisher.MARKDOWN_IMAGE_RE.search(doing[step.end():end]),
                    f"{story.source_path}: {step.group(0)}",
                )

    def test_first_apply_second_apply_noop_and_manual_drift_conflict(self):
        gateway = MemoryGateway()
        foreign_before = copy.deepcopy(gateway.foreign)

        first_plan = publisher.build_plan(self.source, gateway.snapshot("store-a", self.source.publisher))
        self.assertTrue(all(item.action == "create" for item in first_plan))
        first = publisher.apply_plan(gateway, "store-a", self.source, first_plan)
        self.assertEqual(len(self.source.nodes), first["counts"]["created"])
        self.assertEqual(0, first["counts"]["noop"])
        self.assertEqual("published", first["linkGraph"]["action"])

        node_times = {key: value["updatedAt"] for key, value in gateway.nodes.items()}
        store_time = gateway.store_updated_at
        second_plan = publisher.build_plan(self.source, gateway.snapshot("store-a", self.source.publisher))
        self.assertTrue(all(item.action == "verify-noop" for item in second_plan))
        second = publisher.apply_plan(gateway, "store-a", self.source, second_plan)
        self.assertEqual(len(self.source.nodes), second["counts"]["noop"])
        self.assertEqual(node_times, {key: value["updatedAt"] for key, value in gateway.nodes.items()})
        self.assertEqual(store_time, gateway.store_updated_at)
        self.assertEqual("noop", second["linkGraph"]["action"])
        self.assertEqual(1, len(gateway.link_graph["history"]))

        drifted = gateway.nodes["daily-02-routing-and-protocols"]
        drifted["content"] += "\n人工修改"
        drifted["contentSha256"] = publisher.sha256_text(drifted["content"])
        drifted["updatedAt"] = gateway.store_updated_at + 1
        conflict_plan = publisher.build_plan(self.source, gateway.snapshot("store-a", self.source.publisher))
        conflict = next(item for item in conflict_plan if item.node.source_id == "daily-02-routing-and-protocols")
        self.assertEqual("conflict", conflict.action)
        before_apply = copy.deepcopy(gateway.nodes)
        with self.assertRaises(publisher.ApiConflict):
            publisher.apply_plan(gateway, "store-a", self.source, conflict_plan)
        self.assertEqual(before_apply, gateway.nodes)
        self.assertEqual(foreign_before, gateway.foreign)

    def test_mid_run_failure_rolls_back_only_current_run_creates(self):
        gateway = MemoryGateway(fail_after=5)
        plan = publisher.build_plan(self.source, gateway.snapshot("store-a", self.source.publisher))
        with self.assertRaises(publisher.TutorialError):
            publisher.apply_plan(gateway, "store-a", self.source, plan)
        self.assertEqual({}, gateway.nodes)
        self.assertEqual("人工保留内容", gateway.foreign["title"])

    def test_manual_graph_draft_is_not_overwritten(self):
        gateway = MemoryGateway()
        plan = publisher.build_plan(self.source, gateway.snapshot("store-a", self.source.publisher))
        publisher.apply_plan(gateway, "store-a", self.source, plan)
        manual = copy.deepcopy(gateway.link_graph["published"])
        manual["surfaces"][0]["label"] = "人工草稿"
        manual["generator"] = "manual-editor"
        manual["graphSha256"] = "f" * 64
        gateway.link_graph["draft"] = manual

        with self.assertRaisesRegex(publisher.ApiConflict, "人工图谱草稿"):
            publisher.stage_link_graph(gateway, "store-a", self.source, publisher._source_revision())
        self.assertEqual("人工草稿", gateway.link_graph["draft"]["surfaces"][0]["label"])

    def test_stale_automated_graph_draft_is_replaced(self):
        gateway = MemoryGateway()
        publisher.apply_plan(
            gateway,
            "store-a",
            self.source,
            publisher.build_plan(self.source, gateway.snapshot("store-a", self.source.publisher)),
        )
        first_source = dataclasses.replace(self.source, manifest_sha256="a" * 64)
        first = publisher.stage_link_graph(gateway, "store-a", first_source, "revision-a")
        self.assertEqual("drafted", first["action"])

        second_source = dataclasses.replace(self.source, manifest_sha256="b" * 64)
        second = publisher.stage_link_graph(gateway, "store-a", second_source, "revision-b")

        self.assertEqual("drafted", second["action"])
        self.assertEqual("b" * 64, gateway.link_graph["draft"]["manifestSha256"])
        self.assertEqual(publisher.GRAPH_GENERATOR, gateway.link_graph["draft"]["generator"])

    def test_graph_publish_failure_restores_updated_content(self):
        gateway = MemoryGateway()
        first_plan = publisher.build_plan(self.source, gateway.snapshot("store-a", self.source.publisher))
        publisher.apply_plan(gateway, "store-a", self.source, first_plan)
        before = copy.deepcopy(gateway.nodes)

        changed_node = dataclasses.replace(
            self.source.nodes[0],
            content=self.source.nodes[0].content + "\n\n受控更新",
            source_sha256=publisher.sha256_text(self.source.nodes[0].content + "\n\n受控更新"),
        )
        changed_source = dataclasses.replace(
            self.source,
            manifest_sha256="e" * 64,
            nodes=[changed_node, *self.source.nodes[1:]],
        )
        plan = publisher.build_plan(changed_source, gateway.snapshot("store-a", changed_source.publisher))
        gateway.fail_graph_publish = True
        with self.assertRaisesRegex(publisher.TutorialError, "图谱发布失败"):
            publisher.apply_plan(gateway, "store-a", changed_source, plan)
        self.assertEqual(before[changed_node.source_id]["content"], gateway.nodes[changed_node.source_id]["content"])
        self.assertEqual(
            before[changed_node.source_id]["contentSha256"],
            gateway.nodes[changed_node.source_id]["contentSha256"],
        )

    def test_committed_graph_publish_is_reconciled_after_response_loss(self):
        gateway = MemoryGateway()
        gateway.lose_graph_publish_response = True
        plan = publisher.build_plan(self.source, gateway.snapshot("store-a", self.source.publisher))

        applied = publisher.apply_plan(gateway, "store-a", self.source, plan)

        self.assertTrue(applied["linkGraph"]["reconciled"])
        self.assertEqual(len(self.source.nodes), len(gateway.nodes))
        self.assertEqual(
            gateway.link_graph["draft"]["graphSha256"],
            gateway.link_graph["published"]["graphSha256"],
        )

    def test_committed_node_update_is_discovered_after_response_loss(self):
        gateway = MemoryGateway()
        publisher.apply_plan(
            gateway,
            "store-a",
            self.source,
            publisher.build_plan(self.source, gateway.snapshot("store-a", self.source.publisher)),
        )
        before = copy.deepcopy(gateway.nodes)
        changed_node = dataclasses.replace(
            self.source.nodes[0],
            content=self.source.nodes[0].content + "\n\n响应丢失更新",
            source_sha256=publisher.sha256_text(self.source.nodes[0].content + "\n\n响应丢失更新"),
        )
        changed_source = dataclasses.replace(
            self.source,
            manifest_sha256="d" * 64,
            nodes=[changed_node, *self.source.nodes[1:]],
        )
        gateway.lose_put_response_for.add(changed_node.source_id)

        with self.assertRaisesRegex(publisher.TutorialError, "节点响应丢失"):
            publisher.apply_plan(
                gateway,
                "store-a",
                changed_source,
                publisher.build_plan(changed_source, gateway.snapshot("store-a", changed_source.publisher)),
            )

        self.assertEqual(before[changed_node.source_id]["content"], gateway.nodes[changed_node.source_id]["content"])
        self.assertEqual(
            before[changed_node.source_id]["contentSha256"],
            gateway.nodes[changed_node.source_id]["contentSha256"],
        )

    def test_updated_children_are_restored_before_new_parent_is_deleted(self):
        gateway = MemoryGateway()
        publisher.apply_plan(
            gateway,
            "store-a",
            self.source,
            publisher.build_plan(self.source, gateway.snapshot("store-a", self.source.publisher)),
        )
        new_parent = dataclasses.replace(
            self.source.nodes[0],
            source_id="rollback-parent",
            kind="folder",
            title="回滚父目录",
            source_path="rollback-parent",
            content="",
            source_sha256=publisher.sha256_text(""),
            parent_source_id=None,
        )
        reparented = dataclasses.replace(self.source.nodes[0], parent_source_id=new_parent.source_id)
        changed_source = dataclasses.replace(
            self.source,
            manifest_sha256="c" * 64,
            nodes=[new_parent, reparented, *self.source.nodes[1:]],
        )
        gateway.fail_after = gateway.put_count + 2

        with self.assertRaisesRegex(publisher.TutorialError, "中途失败"):
            publisher.apply_plan(
                gateway,
                "store-a",
                changed_source,
                publisher.build_plan(changed_source, gateway.snapshot("store-a", changed_source.publisher)),
            )

        self.assertNotIn(new_parent.source_id, gateway.nodes)
        self.assertIsNone(gateway.nodes[reparented.source_id]["parentId"])

    def test_primary_write_is_reconciled_after_committed_response_loss(self):
        gateway = MemoryGateway()
        gateway.lose_primary_response_after_commit = True

        applied = publisher.apply_plan(
            gateway,
            "store-a",
            self.source,
            publisher.build_plan(self.source, gateway.snapshot("store-a", self.source.publisher)),
        )

        self.assertEqual("reconciled", applied["primary"]["action"])
        self.assertEqual(gateway.nodes[self.source.primary_source_id]["id"], gateway.primary_entry_id)

    def test_primary_write_retries_after_transient_precommit_failure(self):
        gateway = MemoryGateway()
        gateway.fail_primary_before_commit = True

        applied = publisher.apply_plan(
            gateway,
            "store-a",
            self.source,
            publisher.build_plan(self.source, gateway.snapshot("store-a", self.source.publisher)),
        )

        self.assertEqual("reconciled", applied["primary"]["action"])
        self.assertEqual(2, applied["primary"]["attempts"])
        self.assertEqual(gateway.nodes[self.source.primary_source_id]["id"], gateway.primary_entry_id)

    def test_graph_only_revision_comes_from_remote_content(self):
        gateway = MemoryGateway()
        plan = publisher.build_plan(self.source, gateway.snapshot("store-a", self.source.publisher))
        publisher.apply_plan(gateway, "store-a", self.source, plan)
        snapshot = gateway.snapshot("store-a", self.source.publisher)
        self.assertEqual(publisher._source_revision(), publisher._snapshot_source_revision(snapshot, self.source))

    def test_unexpected_managed_node_fails_closed(self):
        gateway = MemoryGateway()
        gateway.nodes["chapter-legacy"] = {
            "id": "legacy",
            "isFolder": False,
            "title": "旧章节",
            "metadata": {"lastAppliedSha256": publisher.sha256_text("旧")},
            "metadataSha256": "legacy",
            "contentSha256": publisher.sha256_text("旧"),
            "content": "旧",
            "managed": True,
            "sourceId": "chapter-legacy",
            "updatedAt": 1,
        }
        with self.assertRaises(publisher.ApiConflict):
            publisher.build_plan(self.source, gateway.snapshot("store-a", self.source.publisher))

    def _seed_legacy_store(self) -> MemoryGateway:
        gateway = MemoryGateway()
        ts = 1
        index_content = "# 旧版索引"
        index_sha = publisher.sha256_text(index_content)
        index_meta = {
            "publisher": self.source.publisher,
            "sourceId": "book-index",
            "sourcePath": "book-index.md",
            "sourceSha256": index_sha,
            "manifestSha256": "0" * 64,
            "sourceRevision": "legacy-rev",
            "kind": "document",
            "lastAppliedSha256": index_sha,
            "createdByRunId": "legacy-run",
            "lastAppliedRunId": "legacy-run",
        }
        gateway.nodes["book-index"] = {
            "id": "node-book-index",
            "parentId": None,
            "isFolder": False,
            "title": "旧版目录",
            "metadata": index_meta,
            "metadataSha256": publisher.sha256_text("\n".join(f"{k}:{index_meta[k]}" for k in sorted(index_meta))),
            "contentSha256": index_sha,
            "content": index_content,
            "managed": True,
            "sourceId": "book-index",
            "updatedAt": ts,
        }
        gateway.primary_entry_id = "node-book-index"
        folder_ids = [sid for sid in self.source.retired_source_ids if sid.startswith("part-")]
        for fid in folder_ids:
            ts += 1
            empty_sha = publisher.sha256_text("")
            meta = {
                "publisher": self.source.publisher,
                "sourceId": fid,
                "sourcePath": fid,
                "sourceSha256": empty_sha,
                "manifestSha256": "0" * 64,
                "sourceRevision": "legacy-rev",
                "kind": "folder",
                "lastAppliedSha256": empty_sha,
                "createdByRunId": "legacy-run",
                "lastAppliedRunId": "legacy-run",
            }
            gateway.nodes[fid] = {
                "id": f"node-{fid}",
                "parentId": None,
                "isFolder": True,
                "title": fid,
                "metadata": meta,
                "metadataSha256": publisher.sha256_text("\n".join(f"{k}:{meta[k]}" for k in sorted(meta))),
                "contentSha256": empty_sha,
                "content": "",
                "managed": True,
                "sourceId": fid,
                "updatedAt": ts,
            }
        for sid in self.source.retired_source_ids:
            if sid.startswith("part-"):
                continue
            ts += 1
            parent_sid = "part-practical" if sid.startswith("practical-") else "part-basic"
            body = f"# {sid}"
            sha = publisher.sha256_text(body)
            meta = {
                "publisher": self.source.publisher,
                "sourceId": sid,
                "sourcePath": f"legacy/{sid}.md",
                "sourceSha256": sha,
                "manifestSha256": "0" * 64,
                "sourceRevision": "legacy-rev",
                "kind": "document",
                "lastAppliedSha256": sha,
                "createdByRunId": "legacy-run",
                "lastAppliedRunId": "legacy-run",
            }
            gateway.nodes[sid] = {
                "id": f"node-{sid}",
                "parentId": f"node-{parent_sid}",
                "isFolder": False,
                "title": sid,
                "metadata": meta,
                "metadataSha256": publisher.sha256_text("\n".join(f"{k}:{meta[k]}" for k in sorted(meta))),
                "contentSha256": sha,
                "content": body,
                "managed": True,
                "sourceId": sid,
                "updatedAt": ts,
            }
        gateway.store_updated_at = ts
        return gateway

    def test_legacy_upgrade_retires_unmodified_nodes_and_protects_manual_edits(self):
        # 1. 干净旧库升级：创建 21 个新节点、更新 book-index、自底向上退役 42 个旧节点，二次 apply 全 noop
        gateway = self._seed_legacy_store()
        plan = publisher.build_plan(self.source, gateway.snapshot("store-a", self.source.publisher))
        self.assertEqual(21, sum(1 for item in plan if item.action == "create"))
        self.assertEqual(1, sum(1 for item in plan if item.action == "update"))
        self.assertEqual(42, sum(1 for item in plan if item.action == "retire"))
        retire_actions = [item for item in plan if item.action == "retire"]
        first_folder_idx = next(i for i, item in enumerate(retire_actions) if item.node.kind == "folder")
        self.assertTrue(all(item.node.kind == "document" for item in retire_actions[:first_folder_idx]))
        self.assertTrue(all(item.node.kind == "folder" for item in retire_actions[first_folder_idx:]))

        applied = publisher.apply_plan(gateway, "store-a", self.source, plan)
        self.assertEqual(21, applied["counts"]["created"])
        self.assertEqual(1, applied["counts"]["updated"])
        self.assertEqual(42, applied["counts"]["retired"])
        self.assertEqual("published", applied["linkGraph"]["action"])
        self.assertEqual({node.source_id for node in self.source.nodes}, set(gateway.nodes.keys()))

        second_plan = publisher.build_plan(self.source, gateway.snapshot("store-a", self.source.publisher))
        self.assertTrue(all(item.action == "verify-noop" for item in second_plan))
        second = publisher.apply_plan(gateway, "store-a", self.source, second_plan)
        self.assertEqual(0, second["counts"]["retired"])
        self.assertEqual(len(self.source.nodes), second["counts"]["noop"])
        self.assertEqual("noop", second["linkGraph"]["action"])

        # 2. 人工编辑过的旧节点必须报 conflict 并拒绝整批写入
        edited_gateway = self._seed_legacy_store()
        edited_gateway.nodes["chapter-11"]["content"] += "\n人工补充"
        edited_gateway.nodes["chapter-11"]["contentSha256"] = publisher.sha256_text(
            edited_gateway.nodes["chapter-11"]["content"]
        )
        before = copy.deepcopy(edited_gateway.nodes)
        conflict_plan = publisher.build_plan(self.source, edited_gateway.snapshot("store-a", self.source.publisher))
        conflict = next(item for item in conflict_plan if item.node.source_id == "chapter-11")
        self.assertEqual("conflict", conflict.action)
        with self.assertRaises(publisher.ApiConflict):
            publisher.apply_plan(edited_gateway, "store-a", self.source, conflict_plan)
        self.assertEqual(before, edited_gateway.nodes)

        # 3. 任意待退役节点带评论或 Agent 运行记录，应在删除任何旧节点前即被 build_plan 预检拦截
        commented_gateway = self._seed_legacy_store()
        commented_gateway.commented_nodes.add("chapter-05")
        before_commented = copy.deepcopy(commented_gateway.nodes)
        commented_plan = publisher.build_plan(self.source, commented_gateway.snapshot("store-a", self.source.publisher))
        blocked = next(item for item in commented_plan if item.node.source_id == "chapter-05")
        self.assertEqual("conflict", blocked.action)
        with self.assertRaises(publisher.ApiConflict):
            publisher.apply_plan(commented_gateway, "store-a", self.source, commented_plan)
        self.assertEqual(before_commented, commented_gateway.nodes)
        self.assertIsNone(commented_gateway.link_graph["published"])

        # 4. 非退役子节点挂在旧目录下时，也必须在预检阶段拦下
        non_empty_gateway = self._seed_legacy_store()
        non_empty_gateway.nodes["human-child"] = {
            "id": "human-child-1",
            "parentId": "node-part-basic",
            "isFolder": False,
            "title": "人工补充笔记",
            "metadata": {"owner": "human"},
            "metadataSha256": "human-meta",
            "contentSha256": publisher.sha256_text("人工笔记"),
            "content": "人工笔记",
            "managed": False,
            "updatedAt": 999,
        }
        non_empty_plan = publisher.build_plan(self.source, non_empty_gateway.snapshot("store-a", self.source.publisher))
        folder_conflict = next(item for item in non_empty_plan if item.node.source_id == "part-basic")
        self.assertEqual("conflict", folder_conflict.action)
        with self.assertRaises(publisher.ApiConflict):
            publisher.apply_plan(non_empty_gateway, "store-a", self.source, non_empty_plan)

        # 5. 首个退役请求已在服务端提交但响应丢失：不得回滚删除新节点，便于直接重跑 apply 收口
        lost_retire_gateway = self._seed_legacy_store()
        lost_plan = publisher.build_plan(self.source, lost_retire_gateway.snapshot("store-a", self.source.publisher))
        first_retire_id = next(item.node.source_id for item in lost_plan if item.action == "retire")
        lost_retire_gateway.lose_retire_response_for.add(first_retire_id)
        with self.assertRaisesRegex(publisher.TutorialError, "迁移退役中断"):
            publisher.apply_plan(lost_retire_gateway, "store-a", self.source, lost_plan)
        self.assertIn("init-01-start-and-access", lost_retire_gateway.nodes)
        self.assertNotIn(first_retire_id, lost_retire_gateway.nodes)
        self.assertIsNone(lost_retire_gateway.link_graph["published"])
        retry_plan = publisher.build_plan(self.source, lost_retire_gateway.snapshot("store-a", self.source.publisher))
        retry_applied = publisher.apply_plan(lost_retire_gateway, "store-a", self.source, retry_plan)
        self.assertEqual("published", retry_applied["linkGraph"]["action"])
        self.assertEqual({node.source_id for node in self.source.nodes}, set(lost_retire_gateway.nodes.keys()))

        # 6. 首次发布时若图谱发布失败，主文档引用不得指向已被回滚删除的节点
        first_fail_gateway = MemoryGateway(fail_graph_publish=True)
        first_fail_plan = publisher.build_plan(self.source, first_fail_gateway.snapshot("store-a", self.source.publisher))
        with self.assertRaisesRegex(publisher.TutorialError, "图谱发布失败"):
            publisher.apply_plan(first_fail_gateway, "store-a", self.source, first_fail_plan)
        self.assertEqual({}, first_fail_gateway.nodes)
        self.assertIsNone(first_fail_gateway.primary_entry_id)

    def test_placeholder_secret_and_self_reported_tenant_are_rejected(self):
        known_titles = {node.title for node in self.source.nodes if node.kind == "document"}
        story = next(node for node in self.source.nodes if node.source_id == "init-01-start-and-access")
        next_story = next(node for node in self.source.nodes if node.source_id == "init-02-provider-pockets")
        for bad in ("\n{{IMG:missing}}", '\n{"tenantId":"other"}', "\n请看第 99 章", "\n[[不存在的目标标题]]"):
            changed = publisher.dataclasses.replace(story, content=story.content + bad)
            with self.assertRaises(publisher.TutorialError):
                publisher._validate_story(changed, next_story.title, known_titles)

    def test_all_wikilinks_resolve_and_no_legacy_chapter_refs_exist(self):
        known_titles = {node.title for node in self.source.nodes if node.kind == "document"}
        for node in self.source.nodes:
            if node.kind != "document":
                continue
            self.assertEqual([], publisher.find_unresolved_wikilinks(node.content, known_titles), node.source_path)
            self.assertEqual([], publisher.find_legacy_chapter_references(node.content), node.source_path)

        sample = "[[不存在的故事]]；`[[代码里的忽略]]`\n```text\n第 23 章\n```\n真正遗留的第 20 章"
        self.assertEqual(["不存在的故事"], publisher.find_unresolved_wikilinks(sample, known_titles))
        self.assertEqual(["第 20 章"], publisher.find_legacy_chapter_references(sample))


if __name__ == "__main__":
    unittest.main()
