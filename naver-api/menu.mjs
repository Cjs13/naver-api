// 交互式总控台：多开 / 打开控制台(自动登录) / 停止实例 / 查看状态 / 打开历史实例 / 清除实例数据。
// 由 总控台.cmd 启动；也可直接 node windows/menu.mjs 运行。
// 根目录只保留 总控台.cmd 一个入口，其余操作全部集成在本菜单。
import {spawn, spawnSync} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const manage = join(root, 'windows', 'manage.mjs');
const node = process.execPath;

const rl = createInterface({input: process.stdin, output: process.stdout});
const ask = (q) => new Promise((resolve) => rl.question(q, resolve));
const pause = (ms = 400) => new Promise((r) => setTimeout(r, ms));

// 调用 manage.mjs 的子命令，返回 stdout 文本（继承 stderr）
function manageRun(args, env = {}) {
  const res = spawnSync(node, [manage, ...args], {
    cwd: root, encoding: 'utf8',
    env: {...process.env, ...env},
  });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  return {code: res.status ?? 1, out: res.stdout || ''};
}

// 解析 history 命令输出：instance|port|dataRoot|running
async function listHistory() {
  const {code, out} = manageRun(['history']);
  if (code !== 0) return [];
  return out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const [instance, port, dataRoot, running] = line.split('|');
    return {instance, port: Number(port), dataRoot, running};
  });
}

// 解析 urls 命令输出：instance|port|pid|running
async function listInstances() {
  const {code, out} = manageRun(['urls']);
  if (code !== 0) return [];
  return out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const [instance, port, pid, running] = line.split('|');
    return {instance, port: Number(port), pid, running};
  });
}

function clear() {
  // 通用 ANSI 清屏 + 光标归零（Windows 10+ 终端 / Windows Terminal 均支持）
  process.stdout.write('\x1b[2J\x1b[H');
}

function header(title) {
  clear();
  console.log('==================================================');
  console.log('  Naver API 总控台');
  console.log('==================================================');
  if (title) console.log(`  >>> ${title}\n`);
}

function openBrowser(url) {
  if (process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', url], {detached: true, windowsHide: true, stdio: 'ignore'}).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [url], {detached: true, stdio: 'ignore'}).unref();
  } else {
    spawn('xdg-open', [url], {detached: true, stdio: 'ignore'}).unref();
  }
}

function printInstances(instances) {
  instances.forEach((x, i) => {
    console.log(`  [${i + 1}] ${x.instance}\t端口 ${x.port}\t${x.running === 'running' ? '运行中' : '已停止'}\thttp://127.0.0.1:${x.port}/`);
  });
}

async function menuMain() {
  while (true) {
    header();
    console.log('  1) 多开实例（输入数量，自动分配端口并启动）');
    console.log('  2) 打开控制台（自动登录，免输 Token）');
    console.log('  3) 停止实例（输入 0 全部停止 / 序号停止指定）');
    console.log('  4) 查看实例列表 / 状态详情');
    console.log('  5) 打开历史实例（含已停止的，重新启动并登录）');
    console.log('  6) 清除实例数据（输入 0 全部清除 / 序号清除指定）');
    console.log('  0) 退出');
    console.log('--------------------------------------------------');
    const choice = (await ask('  请选择 [0-6]: ')).trim();

    try {
      if (choice === '1') {
        header('多开实例');
        const nRaw = (await ask('  要启动几个实例？: ')).trim();
        const count = Number(nRaw);
        if (!Number.isInteger(count) || count < 1 || count > 200) {
          console.log('  [错误] 数量必须是 1-200 的整数。');
        } else {
          const portRaw = (await ask('  起始端口（回车默认 18081）: ')).trim();
          const startPort = portRaw === '' ? 18081 : Number(portRaw);
          if (!Number.isInteger(startPort) || startPort < 1 || startPort > 65535) {
            console.log('  [错误] 端口无效。');
          } else {
            const prefixRaw = (await ask('  实例名前缀（回车默认 app）: ')).trim();
            const prefix = prefixRaw || 'app';
            console.log(`\n  正在启动 ${count} 个实例，端口从 ${startPort} 开始自动分配...\n`);
            manageRun(['start-many', String(count), String(startPort), prefix]);
            const instances = await listInstances();
            const running = instances.filter((x) => x.running);
            if (running.length) {
              const ans = (await ask('\n  是否打开全部控制台？[y/N]: ')).trim().toLowerCase();
              if (ans === 'y' || ans === 'yes') {
                for (const x of running) openBrowser(`http://127.0.0.1:${x.port}/`);
                console.log(`  已打开 ${running.length} 个控制台（已自动登录）。`);
              }
            }
          }
        }
        await ask('\n  按回车返回主菜单...');
      } else if (choice === '2') {
        header('打开控制台');
        const instances = await listInstances();
        if (!instances.length) {
          console.log('  暂无实例。请先选择 1) 多开实例 启动实例。');
        } else {
          printInstances(instances);
          const sel = (await ask('\n  输入序号打开（多个用空格分隔，回车取消）: ')).trim();
          const idxs = sel.split(/\s+/).filter(Boolean).map((s) => Number(s) - 1).filter((i) => i >= 0 && i < instances.length);
          if (idxs.length) {
            for (const i of idxs) {
              const x = instances[i];
              if (x.running !== 'running') {
                console.log(`  实例 ${x.instance} 未运行，正在启动...`);
                manageRun(['start', x.instance, String(x.port)]);
              }
              openBrowser(`http://127.0.0.1:${x.port}/`);
            }
            console.log(`  已打开 ${idxs.length} 个控制台（已自动登录，无需输入 Token）。`);
          }
        }
        await ask('\n  按回车返回主菜单...');
      } else if (choice === '3') {
        // 合并原「停止全部实例」与「选择部分实例停止」：输入 0 全部停止，序号停止指定。
        header('停止实例');
        const instances = await listInstances();
        if (instances.length) printInstances(instances);
        else console.log('  暂无运行中的实例。');
        console.log('  [0]  停止全部实例');
        const sel = (await ask('\n  输入 0 停止全部，或输入序号停止指定（多个用空格分隔，回车取消）: ')).trim();
        if (sel === '0') {
          const ans = (await ask('  确认停止全部实例？[y/N]: ')).trim().toLowerCase();
          if (ans === 'y' || ans === 'yes') {
            manageRun(['stopall']);
          } else {
            console.log('  已取消。');
          }
        } else {
          const idxs = sel.split(/\s+/).filter(Boolean).map((s) => Number(s) - 1).filter((i) => i >= 0 && i < instances.length);
          if (idxs.length) {
            for (const i of idxs) manageRun(['stop', instances[i].instance]);
            console.log(`  已处理 ${idxs.length} 个实例。`);
          } else {
            console.log('  已取消或序号无效。');
          }
        }
        await ask('\n  按回车返回主菜单...');
      } else if (choice === '4') {
        header('实例列表 / 状态详情');
        const instances = await listInstances();
        if (!instances.length) {
          console.log('  暂无实例。');
        } else {
          printInstances(instances);
          const sel = (await ask('\n  输入序号查看状态详情（回车返回）: ')).trim();
          const i = Number(sel) - 1;
          if (Number.isInteger(i) && i >= 0 && i < instances.length) {
            const x = instances[i];
            console.log('');
            manageRun(['status', x.instance, String(x.port)]);
          }
        }
        await ask('\n  按回车返回主菜单...');
      } else if (choice === '5') {
        // 打开历史实例：列出所有实例（含已停止），选择后启动并打开控制台。
        header('打开历史实例');
        const instances = await listHistory();
        if (!instances.length) {
          console.log('  暂无历史实例。请先选择 1) 多开实例 启动实例。');
        } else {
          instances.forEach((x, i) => {
            const tag = x.running === 'running' ? '运行中' : '已停止';
            console.log(`  [${i + 1}] ${x.instance}\t端口 ${x.port}\t${tag}\t数据 ${x.dataRoot}`);
          });
          const sel = (await ask('\n  输入序号打开（多个用空格分隔，回车取消）: ')).trim();
          const idxs = sel.split(/\s+/).filter(Boolean).map((s) => Number(s) - 1).filter((i) => i >= 0 && i < instances.length);
          if (idxs.length) {
            for (const i of idxs) {
              const x = instances[i];
              if (x.running !== 'running') {
                console.log(`\n  正在启动历史实例 ${x.instance}（端口 ${x.port}）...`);
                // 用该实例自己的 dataRoot 启动，保证读到原来的 Token / 配置。
                manageRun(['start', x.instance, String(x.port)], {NAVER_DATA_ROOT: x.dataRoot});
              }
              openBrowser(`http://127.0.0.1:${x.port}/`);
            }
            console.log(`\n  已打开 ${idxs.length} 个控制台（自动登录，无需输入 Token）。`);
          }
        }
        await ask('\n  按回车返回主菜单...');
      } else if (choice === '6') {
        header('清除实例数据');
        const instances = await listHistory();
        if (!instances.length) {
          console.log('  暂无实例数据可清除。');
        } else {
          console.log('  ⚠️  警告：清除后该实例的配置、Token、Cookie、任务缓存将永久丢失，无法恢复！\n');
          instances.forEach((x, i) => {
            console.log(`  [${i + 1}] ${x.instance}\t端口 ${x.port}\t${x.running === 'running' ? '运行中(会先停止)' : '已停止'}\t数据 ${x.dataRoot}`);
          });
          console.log('  [0]  清除全部实例数据');
          const sel = (await ask('\n  输入 0 清除全部，或输入序号清除指定（回车取消）: ')).trim();
          if (sel === '0') {
            const ans = (await ask(`  确认清除全部 ${instances.length} 个实例的数据？输入 yes 继续: `)).trim().toLowerCase();
            if (ans === 'yes') {
              manageRun(['cleanall']);
              console.log('  已清除全部实例数据。');
            } else {
              console.log('  已取消。');
            }
          } else {
            const i = Number(sel) - 1;
            if (!sel || !Number.isInteger(i) || i < 0 || i >= instances.length) {
              console.log('  已取消或序号无效。');
            } else {
              const x = instances[i];
              const ans = (await ask(`  确认清除实例 ${x.instance} 的全部数据？输入 yes 继续: `)).trim().toLowerCase();
              if (ans === 'yes') {
                manageRun(['clean', x.instance, String(x.port)], {NAVER_DATA_ROOT: x.dataRoot});
                console.log(`  已清除实例 ${x.instance} 的数据。`);
              } else {
                console.log('  已取消。');
              }
            }
          }
        }
        await ask('\n  按回车返回主菜单...');
      } else if (choice === '0') {
        console.log('  已退出。');
        rl.close();
        break;
      } else {
        console.log('  [错误] 无效选择，请输入 0-6。');
        await pause(600);
      }
    } catch (e) {
      console.log('  [错误] ' + (e?.message || String(e)));
      await ask('\n  按回车返回主菜单...');
    }
  }
}

menuMain().catch((e) => { console.error(e); rl.close(); process.exitCode = 1; });
