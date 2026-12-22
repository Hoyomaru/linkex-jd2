// テストを型チェックするための、node:test と node:assert/strict の最小限の型。
// テストで使うものだけを書いている（@types/node を入れずに済ませるため）。新しく使うものは足す

declare module 'node:test' {
  export function test(name: string, fn: () => void | Promise<void>): void;
  export function after(fn: () => void): void;
  export const mock: {
    timers: {
      enable(opts: { apis: ('setTimeout' | 'setInterval' | 'Date')[]; now: number }): void;
      tick(ms: number): void;
      reset(): void;
    };
  };
}

declare module 'node:assert/strict' {
  interface Assert {
    equal(actual: unknown, expected: unknown, message?: string): void;
    notEqual(actual: unknown, expected: unknown, message?: string): void;
    deepEqual(actual: unknown, expected: unknown, message?: string): void;
    match(value: string, pattern: RegExp, message?: string): void;
    ok(value: unknown, message?: string): asserts value;
    rejects(fn: Promise<unknown> | (() => Promise<unknown>), error?: unknown, message?: string): Promise<void>;
  }
  const assert: Assert;
  export default assert;
}

declare module 'node:fs' {
  export function readFileSync(path: URL, encoding: 'utf8'): string;
  export function mkdtempSync(prefix: string): string;
  export function rmSync(path: string, opts: { recursive: boolean; force: boolean }): void;
}

declare module 'node:url' {
  export function fileURLToPath(url: URL): string;
  export function pathToFileURL(path: string): URL;
}

declare function setImmediate(fn: () => void): void;
