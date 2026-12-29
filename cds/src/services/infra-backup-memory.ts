/** Process RSS, not allocated bytes. The database is shared by concurrent clients. */
export interface MysqlExportMemory {
  unit: 'KiB';
  samples: number;
  server: { before: number; sampledPeak: number; after: number } | null;
  dump: { before: 0; sampledPeak: number; after: 0 } | null;
  gzip: { before: 0; sampledPeak: number; after: 0 } | null;
}

// Only use the database daemon and the two child PIDs we actually launched.
// Reading all processes on every tick makes the probe itself a source of load.
// Never read the command line, environment, database payload or tool output.
const sampler = String.raw`
cds_mysql_rss() {
  cds_kb=0
  [ "$1" != 0 ] || return 1
  while read -r key value rest; do
    case "$key" in
      Name:) case "$2:$value" in
        server:mysqld|server:mariadbd|mysqldump:mysqldump|mysqldump:mariadb-dump|gzip:gzip) ;;
        *) return 1 ;;
      esac ;;
      VmRSS:) case "$value" in ''|*[!0-9]*) return 1 ;; esac
        cds_kb=$value
        return 0 ;;
    esac
  done < "/proc/$1/status"
  return 1
}
cds_mysql_server=1
if ! cds_mysql_rss 1 server 2>/dev/null; then
  cds_mysql_server=$(pidof mysqld mariadbd 2>/dev/null) || cds_mysql_server=0
  case "$cds_mysql_server" in ''|*[!0-9]*) cds_mysql_server=0 ;; esac
fi
cds_mysql_record() {
  cds_mysql_rss "$cds_mysql_server" server 2>/dev/null || cds_kb=0
  printf '\ncds-mysql-rss-v1 %s %s\n' "$1" "$cds_kb" >&2 || :
}
cds_mysql_watch() {
  unset MYSQL_PWD MYSQL_ROOT_PASSWORD MYSQL_PASSWORD MARIADB_ROOT_PASSWORD MARIADB_PASSWORD
  samples=0; peak=0; db=0; misses=0
  while [ -r "/proc/$1/status" ] && [ -r "/proc/$$/status" ]; do
    if cds_mysql_rss "$1" "$2"; then
      [ "$cds_kb" -le "$peak" ] || peak=$cds_kb
      samples=$((samples+1)); misses=0
    else
      misses=$((misses+1))
      # A launcher may briefly exec an interpreter before the client.
      [ "$misses" -lt 8 ] || break
    fi
    cds_mysql_rss "$cds_mysql_server" server || cds_kb=0
    [ "$cds_kb" -le "$db" ] || db=$cds_kb
    if [ "$samples" -lt 8 ]; then sleep 0.05 || break
    elif [ "$samples" -lt 64 ]; then sleep 0.10 || break
    else sleep 1 || break
    fi
  done
  printf '\ncds-mysql-rss-v1 %s %s %s %s\n' "$2" "$samples" "$peak" "$db"
}
# Save stdin on fd 6 before backgrounding: POSIX otherwise feeds gzip /dev/null.
# Each stage reaps both of its own children. Only the tool decides its status.
cds_mysql_run() {
  if [ ! -r "/proc/$$/status" ] || ! command -v sleep >/dev/null 2>&1; then
    "$@"
    return $?
  fi
  "$@" <&6 6<&- &
  worker=$!
  cds_mysql_watch "$worker" "$1" </dev/null 6<&- 4>&- 3>&- >&2 2>/dev/null &
  watcher=$!
  # Do not keep the pipe open while waiting for telemetry. gzip can finish
  # as soon as mysqldump closes its copy. Stage status uses fd 4.
  exec 1>&-
  wait "$worker"
  result=$?
  wait "$watcher" 2>/dev/null || :
  return "$result"
} 6<&0
`;

/** The original fd3 archive and fd4 exit statuses stay separate from the numeric stderr channel. */
export function monitorMysqlDump(script: string): string {
  return [sampler, 'cds_mysql_record before', '(', script, ')', 'rc=$?', 'cds_mysql_record after', 'exit "$rc"'].join('\n');
}

export function parseMysqlExportMemory(stderr: string): MysqlExportMemory | undefined {
  const rows = stderr.split(/\r?\n/).filter(row => row.startsWith('cds-mysql-rss-v1 '));
  if (rows.length !== 4) return;
  const entry = (name: string, count: number) => {
    const matches = rows.filter(row => row.startsWith('cds-mysql-rss-v1 ' + name + ' '));
    if (matches.length !== 1) return;
    const cells = matches[0].split(' ').slice(2);
    if (cells.length === count && cells.every(v => /^[0-9]{1,12}$/.test(v))) return cells.map(Number);
  };
  const start = entry('before', 1), end = entry('after', 1);
  const dump = entry('mysqldump', 3), gzip = entry('gzip', 3);
  if (!start || !end || !dump || !gzip) return;
  const before = start[0], after = end[0], samples = dump[0] + gzip[0];
  if (!samples) return;
  const tool = ([n, peak]: number[]) => n && peak ? { before: 0 as const, sampledPeak: peak, after: 0 as const } : null;
  return {
    unit: 'KiB', samples,
    server: before && after && Math.max(dump[2], gzip[2]) > 0
      ? { before, sampledPeak: Math.max(before, after, dump[2], gzip[2]), after } : null,
    dump: tool(dump), gzip: tool(gzip),
  };
}

export function mysqlMemoryObservation(enabled: boolean, stderr: string) {
  if (!enabled) return { memoryStatus: 'disabled' as const };
  const memory = parseMysqlExportMemory(stderr);
  if (!memory) return { memoryStatus: 'unavailable' as const };
  return { memory, memoryStatus: memory.server && memory.dump && memory.gzip ? 'sampled' as const : 'partial' as const };
}

type Target = { id: string; projectId?: string };
type Outcome = Target & { exportProgress?: import('./infra-backup-progress.js').ExportProgress };
const targetKey = (t: Target) => JSON.stringify([t.projectId, t.id]);

/** A startup retry must not turn a missing observation for a retained export green. */
export function mysqlMemoryIssues(outcomes: readonly Outcome[], retained: readonly Target[], previous: unknown) {
  const carried = new Set(Array.isArray(previous) ? previous : []);
  return [
    ...retained.map(targetKey).filter(key => carried.has(key)),
    ...outcomes.filter(o => o.exportProgress?.memoryStatus === 'partial'
      || o.exportProgress?.memoryStatus === 'unavailable').map(targetKey),
  ];
}

/** Independent daily-health criterion. Never changes backup coverage or recovery timestamps. */
export function mysqlMemoryFindings(health: unknown) {
  const issues = (health as { mysqlMemoryIssues?: unknown } | null)?.mysqlMemoryIssues;
  if (!Array.isArray(issues) || !issues.length) return [];
  return [{ id: 'backup.mysql.memory.incomplete', severity: 'warn' as const,
    message: String(issues.length) + ' 个 MySQL 备份目标缺少完整的内存采样。请检查容器进程可见性和导出耗时。缺样不代表备份失败。' }];
}
