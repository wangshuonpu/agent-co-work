import { resolve } from 'node:path';
import { Accounts, inviteOrigin } from './accounts.js';
import { Project } from './project.js';
import { Store } from './store.js';

try {
  if (process.env.COWORK_AUTH_MODE !== 'invite') throw new Error('请先设置 COWORK_AUTH_MODE=invite');
  const origin = inviteOrigin(process.env.COWORK_PUBLIC_ORIGIN);
  const store = new Store(process.env.COWORK_DB ?? resolve('data/ai-cowork.sqlite'));
  try {
    const project = new Project(store);
    const person = project.person(process.argv[2] ?? 'varsha');
    const { token, expiresAt } = new Accounts(project, origin).issueInvite(person, person.id);
    console.log(`${person.name} 的一次性邀请码（有效期至 ${expiresAt}）\n${token}`);
  } finally {
    store.db.close();
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : '无法生成邀请');
  process.exitCode = 1;
}
