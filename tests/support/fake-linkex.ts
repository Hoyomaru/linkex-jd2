/**
 * 偽の Linkex。アカウントごとの転送量・自分のファイル・ゴミ箱と、共有のファイルをメモリに持ち、
 * 拡張機能が使う API（shared/linkex-endpoints.ts）に本物と同じ形で答える。
 * 通信のしかたには関わらない（結合テストは chrome の偽物から、E2E は偽のページから呼ぶ）
 */
import { linkexEndpoints } from '../../src/shared/linkex-endpoints.ts';

export interface FakeFile {
  id: string;
  name: string;
  size: number;
  hash: string;
}

export interface FakeAccount {
  uid: string;
  name: string;
  usedTraffic: number;
  totalTraffic: number;
  files: FakeFile[];
  trash: FakeFile[];
}

export interface FakeReply {
  status: number;
  headers: Record<string, string>;
  body: any;
}

/** API の呼び先の名前（copyFromShare・fileGet など）。file/get は共有のファイルと自分のファイルを分ける */
export type FakeApiName = keyof typeof linkexEndpoints;

export interface FakeCall {
  name: FakeApiName;
  uid: string;
  at: number;
  /** 対象のファイル（ファイルを指す呼び出しだけ） */
  fileId?: string;
}

const ok = (data: unknown): FakeReply => ({ status: 200, headers: {}, body: { code: 0, message: 'ok', data } });
const fail = (status: number, message: string, headers: Record<string, string> = {}): FakeReply => ({
  status,
  headers,
  body: { code: status, message },
});
/** 速度制限の断り。retryAfter は秒数 */
export const tooMany = (retryAfter?: number): FakeReply =>
  fail(429, 'too many requests', retryAfter === undefined ? {} : { 'retry-after': String(retryAfter) });

/** 送る中身のどこかにある file_ids（保存と削除で入れ子が違うため） */
function fileIdsIn(payload: any): string[] {
  if (!payload || typeof payload !== 'object') return [];
  if (Array.isArray(payload.file_ids)) return payload.file_ids.map(String);
  return Object.values(payload).flatMap(fileIdsIn);
}

/** 呼び先の名前を、パスと送る中身から決める */
const PATHS = new Map<string, FakeApiName>(
  (
    [
      ['usage', linkexEndpoints.usage()],
      ['traffic', linkexEndpoints.traffic()],
      ['share', linkexEndpoints.share('')],
      ['shareContent', linkexEndpoints.shareContent('')],
      ['copyFromShare', linkexEndpoints.copyFromShare('', '')],
      ['task', linkexEndpoints.task('')],
      ['myFiles', linkexEndpoints.myFiles()],
      ['fileGet', linkexEndpoints.fileGet('')],
      ['moveToTrash', linkexEndpoints.moveToTrash('')],
      ['trashList', linkexEndpoints.trashList()],
      ['deleteForever', linkexEndpoints.deleteForever('')],
    ] as [FakeApiName, { method: string; path: string }][]
  ).map(([name, e]) => [`${e.method} ${e.path}`, name]),
);

export function createFakeLinkex() {
  const accounts = new Map<string, FakeAccount>();
  const shares = new Map<string, { name: string; files: FakeFile[] }>();
  const tasks = new Map<string, { doneAt: number; finish: () => void; finished: boolean }>();
  let nextId = 1;

  const linkex = {
    accounts,
    shares,
    calls: [] as FakeCall[],
    currentUid: '',
    /** 保存（非同期タスク）が終わるまでの時間 */
    copyMs: 1_000,
    /** 応答の差し替え。null を返せば、いつもどおり答える */
    override: null as ((call: FakeCall) => FakeReply | null) | null,

    addAccount(uid: string, name: string, traffic: { used?: number; total?: number } = {}): FakeAccount {
      const account: FakeAccount = {
        uid,
        name,
        usedTraffic: traffic.used ?? 0,
        totalTraffic: traffic.total ?? 100_000_000,
        files: [],
        trash: [],
      };
      accounts.set(uid, account);
      linkex.currentUid ||= uid;
      return account;
    },
    addShare(token: string, name: string, files: FakeFile[]): void {
      shares.set(token, { name, files });
    },
    current(): FakeAccount {
      const account = accounts.get(linkex.currentUid);
      if (!account) throw new Error('偽の Linkex に今のアカウントがありません');
      return account;
    },
    /** 呼ばれた回数 */
    count(name: FakeApiName, fileId?: string): number {
      return linkex.calls.filter((c) => c.name === name && (fileId === undefined || c.fileId === fileId)).length;
    },

    handle(method: string, path: string, payload: any): FakeReply {
      let name = PATHS.get(`${method} ${path}`);
      if (!name) return fail(404, `偽の Linkex にない呼び先です: ${method} ${path}`);
      if (name === 'fileGet' && payload?.share_token) name = 'shareFileGet';
      const me = linkex.current();
      const fileId = payload?.file_id === undefined ? fileIdsIn(payload)[0] : String(payload.file_id);
      const call: FakeCall = { name, uid: me.uid, at: Date.now(), ...(fileId ? { fileId } : {}) };
      linkex.calls.push(call);
      return linkex.override?.(call) ?? answer(call, me, payload);
    },
  };

  function answer(call: FakeCall, me: FakeAccount, payload: any): FakeReply {
    const token = String(payload?.share_token ?? '');
    switch (call.name) {
      case 'usage':
        return ok({ totalSpace: 10 * 1024 ** 3, usedSpace: [...me.files, ...me.trash].reduce((n, f) => n + f.size, 0) });
      case 'traffic':
        return ok({ usedTraffic: me.usedTraffic, totalTraffic: me.totalTraffic, resetTime: 0 });
      case 'share':
        return shares.has(token) ? ok({ share: { name: shares.get(token)!.name } }) : fail(404, 'not found');
      case 'shareContent':
        return list(shares.get(token)?.files ?? []);
      case 'myFiles':
        return list(me.files);
      case 'trashList':
        return list(me.trash);
      case 'shareFileGet':
        return download(
          me,
          shares.get(token)?.files.find((f) => f.id === call.fileId),
        );
      case 'fileGet':
        return download(
          me,
          me.files.find((f) => f.id === call.fileId),
        );
      case 'copyFromShare': {
        const source = shares.get(token)?.files.find((f) => f.id === call.fileId);
        if (!source) return fail(404, 'not found');
        const taskId = `task-${nextId++}`;
        // 頼んだときのアカウントに保存する（途中で切り替えても、保存先は変わらない）
        tasks.set(taskId, {
          doneAt: Date.now() + linkex.copyMs,
          finished: false,
          finish: () => me.files.push({ ...source, id: `copy-${nextId++}` }),
        });
        settleTasks();
        return ok({ taskId });
      }
      case 'task': {
        settleTasks();
        const task = tasks.get(String(payload?.task_id));
        return task ? ok({ task: { status: task.finished ? 'success' : 'running' } }) : fail(404, 'not found');
      }
      case 'moveToTrash': {
        const i = me.files.findIndex((f) => f.id === call.fileId);
        if (i < 0) return fail(404, 'not found');
        me.trash.push(...me.files.splice(i, 1));
        return ok({});
      }
      case 'deleteForever': {
        const i = me.trash.findIndex((f) => f.id === call.fileId);
        if (i < 0) return fail(404, 'not found');
        me.trash.splice(i, 1);
        return ok({});
      }
      default:
        return fail(404, `偽の Linkex は ${call.name} に答えられません`);
    }
  }

  /** 時間がたった保存を終わらせる */
  function settleTasks(): void {
    for (const task of tasks.values()) {
      if (task.finished || Date.now() < task.doneAt) continue;
      task.finished = true;
      task.finish();
    }
  }

  function list(files: FakeFile[]): FakeReply {
    settleTasks();
    return ok({ list: files.map((file) => ({ file: asApiFile(file) })), pagination: { hasNext: false, totalPages: 1 } });
  }

  /** URL を出す。転送量が尽きていれば、本物と同じく forbidden で断る */
  function download(me: FakeAccount, file: FakeFile | undefined): FakeReply {
    if (!file) return fail(404, 'not found');
    if (me.totalTraffic > 0 && me.usedTraffic >= me.totalTraffic) return fail(403, 'forbidden');
    const url = `https://cdn.fastspeedcdn.com/${me.uid}/${nextId++}/${encodeURIComponent(file.name)}/${file.size}`;
    return ok({ file: { ...asApiFile(file), url } });
  }

  const asApiFile = (f: FakeFile) => ({ id: f.id, name: f.name, size: f.size, type: 'file', hash: { vgroup: f.hash } });

  return linkex;
}

export type FakeLinkex = ReturnType<typeof createFakeLinkex>;
