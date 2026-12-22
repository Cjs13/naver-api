import * as XLSX from 'xlsx';

// 账号表格解析：从 base64 的 xlsx 中读取账号/密码，并可选读取「使用人员」列。
// 兼容表头别名：
//   账号     : 账号/账户/帐号/用户名/account/user/username
//   密码     : 密码/password/pwd
//   使用人员 : 使用人员/使用人/人员/姓名/owner
// 只取第一张有数据的工作表；从第 2 行开始读取，账号或密码为空的行跳过。
const ACCOUNT_KEYS = ['账号', '账户', '帐号', '用户名', 'account', 'user', 'username'];
const PASSWORD_KEYS = ['密码', 'password', 'pwd'];
const OWNER_KEYS = ['使用人员', '使用人', '人员', '姓名', 'owner'];

function norm(s) {
  return String(s ?? '').trim().replace(/^\uFEFF/, '').toLowerCase();
}

function findColumns(headerRow) {
  let userCol = -1, pwdCol = -1, ownerCol = -1;
  headerRow.forEach((cell, i) => {
    const v = norm(cell);
    if (userCol < 0 && ACCOUNT_KEYS.some((k) => v === k || v.includes(k))) userCol = i;
    if (pwdCol < 0 && PASSWORD_KEYS.some((k) => v === k || v.includes(k))) pwdCol = i;
    if (ownerCol < 0 && OWNER_KEYS.some((k) => v === k || v.includes(k))) ownerCol = i;
  });
  return {userCol, pwdCol, ownerCol};
}

export function parseAccountsXlsx(base64) {
  if (typeof base64 !== 'string' || !base64) throw new Error('EMPTY_FILE');
  let wb;
  try { wb = XLSX.read(base64, {type: 'base64', raw: false}); }
  catch { throw new Error('INVALID_XLSX'); }
  for (const sheetName of wb.SheetNames) {
    const sheet = wb.Sheets[sheetName];
    if (!sheet) continue;
    const rows = XLSX.utils.sheet_to_json(sheet, {header: 1, defval: '', raw: false, blankrows: false});
    if (!rows.length) continue;
    const {userCol, pwdCol, ownerCol} = findColumns(rows[0]);
    // 首行不是表头（没有可识别列）时，退化为固定 A=账号、B=密码、C=使用人员，并从第 1 行读起。
    const hasHeader = userCol >= 0 && pwdCol >= 0;
    const u = hasHeader ? userCol : 0;
    const p = hasHeader ? pwdCol : 1;
    const o = hasHeader ? ownerCol : 2;
    const start = hasHeader ? 1 : 0;
    const accounts = [];
    for (let i = start; i < rows.length; i++) {
      const row = rows[i] || [];
      const user = String(row[u] ?? '').trim();
      const pwd = String(row[p] ?? '').trim();
      if (!user || !pwd) continue;
      const owner = String(row[o] ?? '').trim();
      const acc = {user, pwd};
      if (owner) acc.owner = owner;
      accounts.push(acc);
    }
    if (accounts.length) {
      return {accounts, sheet: sheetName, total: accounts.length, hasOwnerColumn: o >= 0};
    }
  }
  throw new Error('NO_ACCOUNTS_FOUND');
}

// 生成导出表格：列顺序为 时间范围 / 已完成数 / 总完成数 / 完成率 / 账号 / 密码 / 使用人员。
// rows 中每项应含 st, et, completed, total, rate, user, pwd；可选 owner（使用人员）；错误行用 error 说明。
export function buildResultXlsx(rows, st, et) {
  const header = ['时间范围', '已完成数', '总完成数', '完成率', '账号', '密码', '使用人员'];
  const body = (rows || []).map((r) => {
    const range = (r.st || st) && (r.et || et) ? `${r.st || st} ~ ${r.et || et}` : '';
    return [
      range,
      r.error ? '' : (r.completed ?? 0),
      r.error ? '' : (r.total ?? 0),
      r.error ? (r.error) : (r.rate ?? ''),
      r.user ?? '',
      r.pwd ?? '',
      r.owner ?? '',
    ];
  });
  const ws = XLSX.utils.aoa_to_sheet([header, ...body]);
  ws['!cols'] = [{wch: 42}, {wch: 10}, {wch: 10}, {wch: 22}, {wch: 20}, {wch: 18}, {wch: 14}];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '账号统计');
  return XLSX.write(wb, {type: 'base64', bookType: 'xlsx'});
}

// 导出文件名：<开始时间>_至_<结束时间>_总已完成<N>.xlsx
// 起止时间中的 Windows 非法字符（: \ / * ? " < > |）替换为 '-'，空白折叠为 '_'。
// 总已完成数 = 所有成功行 completed 之和（跳过失败行）。
export function buildExportFilename(rows, st, et) {
  const safe = (v) => String(v ?? '').trim()
    .replace(/[:\\/?"<>|*]/g, '-')
    .replace(/\s+/g, '_');
  let total = 0;
  for (const r of rows || []) {
    if (r?.error) continue;
    const n = Number(r?.completed);
    if (Number.isFinite(n)) total += n;
  }
  const s = safe(st) || '未知';
  const e = safe(et) || '未知';
  return `${s}_至_${e}_总已完成${total}.xlsx`;
}
