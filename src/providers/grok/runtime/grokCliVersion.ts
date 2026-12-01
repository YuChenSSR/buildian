import { execFile } from 'node:child_process';

export function isUnifiedGrokVersion(output: string): boolean {
  const match = /^\s*(?:grok(?: build)?\s+)?v?(\d+)\.\d+\.\d+\b/im.exec(output);
  return Boolean(match && Number(match[1]) >= 2);
}

export function probeUnifiedGrokCli(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(command, ['--version'], { cwd, env, timeout: 3_000, windowsHide: true },
      (error, stdout, stderr) => {
        resolve(!error && isUnifiedGrokVersion(`${stdout}\n${stderr}`));
      });
  });
}
