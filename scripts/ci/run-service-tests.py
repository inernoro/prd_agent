"""按全名运行明确允许使用 CI 隔离 MongoDB / FFmpeg 的 xUnit 集成测试。"""

import argparse
import os
from pathlib import Path
import re
import subprocess
import tempfile
import xml.etree.ElementTree as ET


API = Path(__file__).resolve().parents[2] / "prd-api"
SERVICE = "Category=Integration&Category!=Manual&(CIService=MongoDB|CIService=FFmpeg)"
BATCH = 220  # 限制单个 VSTest 过滤表达式长度，同时减少重复启动测试宿主的开销


def discover(dll, directory, selector):
    listing = directory / "methods.txt"
    listing.unlink(missing_ok=True)
    subprocess.run(["dotnet", "vstest", dll, "--ListFullyQualifiedTests",
                    f"--ListTestsTargetPath:{listing}", f"--TestCaseFilter:{selector}"],
                   cwd=API, check=True)
    names = set(listing.read_text(encoding="utf-8-sig").splitlines())
    if not names or any(not re.fullmatch(r"PrdAgent(?:\.Api)?\.Tests(?:\.\w+)+", name)
                        for name in names):
        raise RuntimeError(f"{dll.name} 的集成测试列表为空或全名无效")
    return names


def exact_filter(names):
    if not names:
        raise ValueError("缺少测试全名")
    return SERVICE + "&(" + "|".join(f"FullyQualifiedName={name}" for name in names) + ")"


def verify_results(path, expected):
    # 同一 Theory 可能有多行数据，每行都必须通过，且每个选中的方法都要出现。
    root = ET.parse(path).getroot()
    methods = {case.get("id"): f"{method.get('className')}.{method.get('name')}"
               for case in root.findall(".//{*}UnitTest")
               for method in case.findall("{*}TestMethod")}
    results = root.findall(".//{*}UnitTestResult")
    actual = {methods[result.get("testId")] for result in results}
    if actual != set(expected):
        raise RuntimeError(f"执行结果与点选方法不一致 {sorted(actual ^ set(expected))}")
    if any(result.get("outcome") != "Passed" for result in results):
        raise RuntimeError("隔离集成测试有跳过或未通过的用例")
    return len(results)


def run_suite(dll, directory, list_only):
    services = ["MongoDB", "FFmpeg"] if dll.stem == "PrdAgent.Api.Tests" else ["MongoDB"]
    selected = set()
    for tool in services:
        group = discover(dll, directory, f"Category=Integration&Category!=Manual&CIService={tool}")
        print(f"{dll.name} 依赖 {tool} 的方法有 {len(group)} 个", flush=True)
        selected.update(group)  # 同时依赖数据库和媒体工具的方法只跑一次。
    names = sorted(selected)
    print(f"{dll.name} 选中 {len(names)} 个集成测试方法", flush=True)
    if list_only:
        print(*names, sep="\n")
        return
    passed = 0
    for offset in range(0, len(names), BATCH):
        batch = names[offset:offset + BATCH]
        report = directory / f"{dll.stem}-{offset}.trx"
        subprocess.run(["dotnet", "vstest", dll, f"--TestCaseFilter:{exact_filter(batch)}",
                        f"--ResultsDirectory:{directory}", f"--Logger:trx;LogFileName={report.name}",
                        "--", "RunConfiguration.TreatNoTestsAsError=true"], cwd=API, check=True)
        passed += verify_results(report, batch)
    print(f"{dll.name} 通过 {passed} 个集成测试用例", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--list", action="store_true", help="仅发现方法，不运行集成测试")
    parser.add_argument("--configuration", default="Release", choices=["Release", "Debug"])
    args = parser.parse_args()
    if not args.list:
        if (os.getenv("GITHUB_ACTIONS") != "true"
                or os.getenv("MONGODB_TEST_CONNECTION") != "mongodb://127.0.0.1:27017"
                or os.getenv("DESIGN_RUN_MONGO_TEST_CONNECTION") != "mongodb://127.0.0.1:27389"):
            raise RuntimeError("仅支持 GitHub Actions 的隔离 MongoDB 实例")
        for tool in ("ffmpeg", "ffprobe"):
            subprocess.run([tool, "-version"], check=True, stdout=subprocess.DEVNULL)
    with tempfile.TemporaryDirectory() as directory:
        for project in ("PrdAgent.Tests", "PrdAgent.Api.Tests"):
            dll = API / "tests" / project / "bin" / args.configuration / "net8.0" / f"{project}.dll"
            run_suite(dll, Path(directory), args.list)


if __name__ == "__main__":
    main()
