import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * 测试用的临时目录，进程结束时统一删掉。
 *
 * 直接用 fs.mkdtempSync 的话，每跑一次测试就在系统临时目录里留一个
 * mc-sync-* 目录。跑几百次之后 %TEMP% 里会堆上千个空仓库，用久了会拖慢
 * 磁盘清理与备份工具，也容易让人误以为有进程在跑。
 *
 * 用例里显式 rmSync 仍然有效（force 幂等），这里只是兜底。
 */
const created: string[] = [];
let hooked = false;

export function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  created.push(dir);
  if (!hooked) {
    hooked = true;
    const cleanup = (): void => {
      while (created.length > 0) {
        const dir = created.pop();
        if (!dir) continue;
        try {
          fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
        } catch {
          // 文件被占用时留着，不能让清理失败把测试结果带崩。
        }
      }
    };
    process.on("exit", cleanup);
  }
  return dir;
}
