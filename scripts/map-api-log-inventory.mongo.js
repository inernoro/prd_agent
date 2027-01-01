// 在已授权的 MAP 数据库用 mongosh --file 手工执行。只读一次全表，低峰运行，超时不重试。
// 按 StartedAt 滚动分龄。bson 是热文档逻辑大小，正文列是 UTF-8 字节（不计 BSON 字段开销）。
// usage-link 仅表示模型调用入口，不代表已扣费。出站、身份和日志访问保守归入 audit。
if (db.getName() !== "prdagent") throw Error("请选择 MAP 的 prdagent 库");
const logs = db.getCollection("apirequestlogs");
const asOf = db.runCommand({ hello: 1 }).localTime;
const older = days => ({ $lt: ["$started", new Date(asOf.getTime() - days * 86400000)] });
const length = field => ({ $strLenBytes: { $ifNull: [field, ""] } });
const matches = (field, regex) => ({ $regexMatch: { input: { $ifNull: [field, ""] }, regex, options: "i" } });
const usage = "^/api/(v1/(chat/completions|images/generations)|open/models/(chat|image))/?$";
const audit = "^/api/(v1/auth|users|logs|instance-sync|agent-api-keys)(/|$)";
const groups = logs.aggregate([
  { $project: {
    started: { $convert: { input: "$StartedAt", to: "date", onError: null, onNull: null } },
    purpose: { $switch: { branches: [
      { case: { $or: [{ $eq: ["$Direction","outbound"] }, { $ne: [{ $ifNull: ["$EmergencyLoginRequestId",null] },null] }] }, then: "audit" },
      { case: matches("$Path", usage), then: "usage-link" },
      { case: matches("$Path", audit), then: "audit" },
    ], default: "diagnostic" } },
    outcome: { $switch: { branches: [
      { case: { $eq: ["$Status","running"] }, then: "running" },
      { case: { $or: [{ $in: ["$Status",["failed","timeout"]] }, { $gte: ["$StatusCode",400] },
        matches("$ApiSummary","^success=false( |$)"), { $ne: [{ $ifNull: ["$ErrorCode",""] },""] }] }, then: "failure" },
      { case: { $and: [{ $gte: ["$StatusCode",200] }, { $lt: ["$StatusCode",400] }] }, then: "success" },
    ], default: "unknown" } },
    bson: { $bsonSize: "$$ROOT" }, request: length("$RequestBody"), response: length("$ResponseBody"), curl: length("$Curl"),
    // 只计算 curl 中确实出现过的原始正文，含 shell 转义、无法逐字匹配的部分不计。
    repeated: { $cond: [{ $and: [{ $gt: [length("$RequestBody"),0] },
      { $gte: [{ $indexOfBytes: [{ $ifNull: ["$Curl",""] }, { $ifNull: ["$RequestBody",""] }] },0] }] },
      length("$RequestBody"),0] },
  } },
  { $group: { _id: { purpose: "$purpose", outcome: "$outcome", age: { $switch: { branches: [
    { case: { $eq: ["$started",null] }, then: "unknown" },
    { case: { $gt: ["$started",asOf] }, then: "future" },
    { case: older(90), then: ">90d" }, { case: older(30), then: "30-90d" },
    { case: older(7), then: "7-30d" }, { case: older(1), then: "1-7d" },
  ], default: "0-1d" } } }, count: { $sum: 1 }, bson: { $sum: "$bson" },
    request: { $sum: "$request" }, response: { $sum: "$response" }, curl: { $sum: "$curl" },
    repeated: { $sum: "$repeated" } } },
  { $sort: { "_id.age": 1, "_id.purpose": 1, "_id.outcome": 1 } },
], { allowDiskUse: false, maxTimeMS: 60000, comment: "map-api-log-inventory" }).toArray();
print(EJSON.stringify({ asOf, groups }, { relaxed: true }));
