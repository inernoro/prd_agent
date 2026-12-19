// 下载器按文件字节写入，普通文件的执行位不在 CDS 交付清单内。
// 保留 Git 的原始路径、对象 ID 和类型。仅将 100755 与 100644 等同。
export function sameDeliveryTree(git, left, right) {
  if (left === right) return true;
  const entries = tree => git(['ls-tree', '--full-tree', '-r', '-z', tree])
    .toString('latin1').split('\0').map(record => record.replace(/^100755 /, '100644 '));
  const a = entries(left), b = entries(right);
  return a.length === b.length && a.every((record, i) => record === b[i]);
}
