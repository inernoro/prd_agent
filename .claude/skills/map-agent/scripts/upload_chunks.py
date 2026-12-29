#!/usr/bin/env python3
"""Send missing MAP file parts with a short-lived ticket on stdin. Never publishes."""
import argparse
import hashlib
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path


class UploadError(Exception):
    pass


class RefreshTicket(UploadError):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise UploadError("上传发生跳转，已停止。请核对原实例。")


def describe(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(2 << 20), b""):
            digest.update(block)
        return dict(fileName=path.name, fileSize=source.tell(), sha256=digest.hexdigest())


def checked_url(instance, task, data):
    url = urllib.parse.urlsplit(instance)
    local = url.hostname in ("localhost", "127.0.0.1", "::1")
    if (not url.hostname or url.username or url.password or url.query or url.fragment
            or not (url.scheme == "https" or (local and url.scheme == "http"))
            or not re.fullmatch(r"[a-f0-9]{32}", task)):
        raise UploadError("请提供原 MAP 实例的 HTTPS 地址和有效的上传标识。")
    part = "/api/open/web-pages/chunk-uploads/" + task + "/part"
    expected = instance.rstrip("/") + part
    # MCP loopback can omit the deployment prefix. Always send to the configured
    # instance, accepting only this exact task route on the same origin.
    origin_route = urllib.parse.urlunsplit((url.scheme, url.netloc, part, "", ""))
    if data.get("uploadUrl") not in (expected, origin_route) or data.get("uploadId") != task:
        raise UploadError("分片地址或任务不匹配，未发送文件。")
    if not re.fullmatch(r"sk-mcp-upload-[A-Za-z0-9_-]+", data.get("uploadToken") or ""):
        raise UploadError("只接受短期分片凭证。")
    return expected


def post_part(client, url, token, block):
    req = urllib.request.Request(url, data=block, headers={
        "Authorization": "Bearer " + token, "Content-Type": "application/octet-stream"})
    for attempt in range(5):
        delay = 2 ** attempt
        try:
            with client.open(req, timeout=120) as reply:
                if json.loads(reply.read(16384)).get("success") is not True:
                    raise UploadError("分片未被确认，请查询原任务进度。")
                return
        except urllib.error.HTTPError as exc:
            if exc.code == 401:
                raise RefreshTicket("请用原 uploadId 重新获取上传凭证和进度。") from None
            if exc.code == 429:
                retry = exc.headers.get("Retry-After", "")
                delay = max(1, min(int(retry), 120)) if retry.isdigit() else 60
            elif exc.code not in (408, 500, 502, 503, 504):
                raise UploadError("分片请求未通过，请核对任务进度和权限。") from None
        except (TimeoutError, ConnectionError, urllib.error.URLError):
            pass
        if attempt < 4:
            time.sleep(delay)
    raise UploadError("传输中断，请查询原任务，只续传缺片。")


def send(path, instance, task, site_id, data):
    url = checked_url(instance, task, data)
    if not site_id and site_id is not None:
        raise UploadError("更新原站需要有效的 siteId。")
    if data.get("targetSiteId") != site_id or data.get("status") != "uploading":
        raise UploadError("站点或状态不匹配，未上传。")
    source = describe(path)
    length = source["fileSize"]
    if length != data["totalBytes"] or source["sha256"] != data["sha256"]:
        raise UploadError("文件不匹配，未上传。请检查文件和原任务。")
    size = data["chunkSize"]
    total = data["totalChunks"]
    if not 0 < size <= 2 << 20 or total != (length + size - 1) // size:
        raise UploadError("分片大小或数量不正确。")
    received = set(data["uploadedChunkIndexes"])
    if len(received) != data["uploadedChunks"] or not received.issubset(range(total)):
        raise UploadError("分片清单不完整，请重新获取进度。")
    client = urllib.request.build_opener(NoRedirect())
    with path.open("rb") as src:
        for index in range(total):
            if index in received:
                continue
            src.seek(index * size)
            chunk = src.read(size)
            if len(chunk) != min(size, length - index * size):
                raise UploadError("上传时源文件发生变化，请先检查原文件。")
            post_part(client, f"{url}?index={index}", data["uploadToken"], chunk)
            if (index + 1) % 16 == 0 or index + 1 == total:
                print(f"{index + 1}/{total}", file=sys.stderr, flush=True)
    return dict(uploadId=task, sent=total - len(received), skipped=len(received),
                nextTool="map_web_complete_upload")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("file", type=Path)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--prepare", action="store_true")
    mode.add_argument("--new", action="store_true")
    mode.add_argument("--site-id")
    parser.add_argument("--instance")
    parser.add_argument("--upload-id")
    opts = parser.parse_args()
    try:
        if opts.prepare:
            result = describe(opts.file)
        else:
            if not opts.instance or not opts.upload_id:
                parser.error("请指定 --instance 和 --upload-id")
            info = json.load(sys.stdin)
            result = send(opts.file, opts.instance, opts.upload_id, opts.site_id, info.get("data", info))
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except RefreshTicket as exc:
        print(exc, file=sys.stderr)
        return 3
    except UploadError as exc:
        print(exc, file=sys.stderr)
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        print("文件或上传指引无法读取，请检查原任务。", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
