import {afterEach,describe,expect,it} from 'vitest';
import {mkdtemp,readFile,readdir,rm,utimes,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {BoardStore} from '../server/store';
import {compareTasks, taskOrderBetween} from '../shared/task-order';
const directories:string[]=[];
afterEach(async()=>{await Promise.all(directories.splice(0).map(path=>rm(path,{recursive:true,force:true})));});
async function fixture(){const root=await mkdtemp(join(tmpdir(),'project-notes-import-'));directories.push(root);return {root,store:new BoardStore(root)};}
const fields={kind:'task' as const,title:'迁移后验证',body:'synthetic fixture',status:'todo' as const,priority:'normal' as const,pinned:false};
describe('source relocation leaves board format compatible',()=>{
 it('reads existing board data after constructing a fresh store with the same data root',async()=>{const {root,store}=await fixture();const created=await store.write({projectId:'project-a',requestId:'migration-create-1',operation:{type:'create',fields}});const before=await readFile(join(root,(await readdir(root))[0]!),'utf8');const fresh=new BoardStore(root);const board=await fresh.read('project-a');expect(board.items[0]?.id).toBe(created.itemId);expect(board.items[0]?.body).toBe('synthetic fixture');expect((await fresh.readAll()).map(b=>b.projectId)).toEqual(['project-a']);expect(await readFile(join(root,(await readdir(root))[0]!),'utf8')).toBe(before);});
 it('keeps project isolation, retry receipts and optimistic revisions',async()=>{const {root,store}=await fixture();const input={projectId:'project-a',requestId:'migration-create-2',operation:{type:'create' as const,fields}};const created=await store.write(input);const replay=await new BoardStore(root).write(input);expect(replay.replayed).toBe(true);expect(replay.itemId).toBe(created.itemId);expect((await store.read('project-b')).items).toHaveLength(0);await store.write({projectId:'project-a',requestId:'migration-update-1',operation:{type:'update',id:created.itemId,expectedRevision:1,fields:{status:'done'}}});await expect(store.write({projectId:'project-a',requestId:'migration-stale-1',operation:{type:'update',id:created.itemId,expectedRevision:1,fields:{title:'stale'}}})).rejects.toThrow(/另一台设备/);});
 it('serializes writers from independent store instances (plugin subprocess + CLI) with the lock file',async()=>{const {root}=await fixture();const writers=Array.from({length:6},()=>new BoardStore(root));await Promise.all(writers.map((store,i)=>store.write({projectId:'project-a',requestId:`concurrent-${i}`,operation:{type:'create',fields:{...fields,title:`并发 ${i}`}}})));const board=await new BoardStore(root).read('project-a');expect(board.items).toHaveLength(6);expect(board.revision).toBe(6);expect((await readdir(root)).filter(name=>name.endsWith('.lock')||name.endsWith('.tmp'))).toEqual([]);});
 it('recovers from a stale lock file left by a crashed writer',async()=>{const {root,store}=await fixture();await store.write({projectId:'project-a',requestId:'lock-seed',operation:{type:'create',fields}});const boardFile=(await readdir(root)).find(name=>name.endsWith('.json'))!;const lock=join(root,boardFile+'.lock');await writeFile(lock,'stale\n');const old=new Date(Date.now()-120_000);await utimes(lock,old,old);const created=await store.write({projectId:'project-a',requestId:'lock-after-stale',operation:{type:'create',fields:{...fields,title:'stale 之后'}}});expect(created.board.items).toHaveLength(2);expect((await readdir(root)).includes(boardFile+'.lock')).toBe(false);});
 it('preserves recycle-bin behavior and never overwrites corrupt files on read',async()=>{const {root,store}=await fixture();const created=await store.write({projectId:'project-a',requestId:'migration-create-3',operation:{type:'create',fields}});const deleted=await store.write({projectId:'project-a',requestId:'migration-delete-1',operation:{type:'delete',id:created.itemId,expectedRevision:1}});expect(deleted.board.items[0]?.deletedAt).not.toBeNull();const restored=await store.write({projectId:'project-a',requestId:'migration-restore-1',operation:{type:'restore',id:created.itemId,expectedRevision:2}});expect(restored.board.items[0]?.deletedAt).toBeNull();const file=join(root,(await readdir(root))[0]!);await writeFile(file,'broken-board');await expect(new BoardStore(root).read('project-a')).rejects.toThrow(/保留原文件/);expect(await readFile(file,'utf8')).toBe('broken-board');});
});

it("persists cross-project order, column-end inserts and completion across independent writes", async () => {
  const { root, store } = await fixture();
  const create = async (projectId: string, title: string, taskPlacement: "top" | "bottom" = "top") => {
    const result = await store.write({ projectId, requestId: `create-task-${title}`, operation: { type: "create", fields: { ...fields, title, status: "doing" }, taskPlacement } });
    return result.board.items.find(item => item.id === result.itemId)!;
  };
  const update = async (item: Awaited<ReturnType<typeof create>>, operation: { fields: Partial<typeof item>; taskOrder?: typeof item.taskOrder }, requestId: string) => {
    const result = await new BoardStore(root).write({ projectId: item.projectId, requestId, operation: { type: "update", id: item.id, expectedRevision: item.revision, ...operation } });
    return result.board.items.find(candidate => candidate.id === item.id)!;
  };
  const ordered = async () => (await new BoardStore(root).readAll()).flatMap(board => board.items).filter(item => item.status === "doing").sort(compareTasks).map(item => item.id);
  const first = await create("project-a", "first");
  const second = await create("project-b", "second", "bottom");
  expect(await ordered()).toEqual([first.id, second.id]);
  const moved = await update(second, { fields: {}, taskOrder: taskOrderBetween(second, undefined, first) }, "move-before-first");
  const flagged = await update(first, { fields: { title: "edited", priority: "high" } }, "flag-edit-first");
  const last = await create("project-b", "last", "bottom");
  expect(await ordered()).toEqual([moved.id, flagged.id, last.id]);
  const completed = await update(moved, { fields: { status: "done" } }, "complete-task");
  expect(completed.completedAt).toBe(completed.updatedAt);
  const renamed = await update(completed, { fields: { title: "edited after completion" } }, "rename-completed-task");
  expect(renamed.completedAt).toBe(completed.completedAt);
  const reopened = await update(renamed, { fields: { status: "doing" } }, "reopen-task");
  expect(reopened.completedAt).toBeUndefined();
  expect(await ordered()).toEqual([second.id, first.id, last.id]);
});
