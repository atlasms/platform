// The channel's rundown templates (newsroom.md §3). Whoever reads the news reads them; they are
// configuration to write.

import { ulid } from '@atlas/contracts';
import { Conflict, NotFound } from '@atlas/service-kit';
import { authorize, mustBeAt, type Caller } from './caller.ts';
import type { NewsroomStore } from './store.ts';
import { MAX_TEMPLATES, nameKey, type RundownTemplate, type TemplateInput } from './template.ts';
import { differs, type Writer } from './writer.ts';

export class Templates {
  private readonly store: NewsroomStore;
  private readonly writer: Writer;
  private readonly now: () => Date;

  constructor(options: { store: NewsroomStore; writer: Writer; now: () => Date }) {
    this.store = options.store;
    this.writer = options.writer;
    this.now = options.now;
  }

  /** All of them, by name. */
  async list(caller: Caller): Promise<RundownTemplate[]> {
    authorize(caller, 'news:read');
    const all = await this.store.templates(caller.channelId);
    return all.sort((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1));
  }

  async get(caller: Caller, id: string): Promise<RundownTemplate> {
    authorize(caller, 'news:read');
    return await this.found(caller, id);
  }

  /** Another channel's is "not found", not "forbidden": a 403 would confirm it exists. */
  async found(caller: Caller, id: string): Promise<RundownTemplate> {
    const template = await this.store.template(id);
    if (template?.channelId !== caller.channelId) throw new NotFound(`rundown template ${id}`);
    return template;
  }

  async create(caller: Caller, input: TemplateInput): Promise<RundownTemplate> {
    authorize(caller, 'config:admin');
    return await this.writer.retrying(async () => {
      const all = await this.store.templates(caller.channelId);
      mustBeFree(all, input.name);
      if (all.length >= MAX_TEMPLATES) {
        throw new Conflict(`a channel has at most ${MAX_TEMPLATES} rundown templates`);
      }
      const at = this.now().toISOString();
      const after: RundownTemplate = {
        ...input,
        id: ulid(),
        channelId: caller.channelId,
        version: 1,
        createdBy: caller.userId,
        createdAt: at,
        updatedAt: at,
      };
      await this.writer.commit(caller, [{ kind: 'template', after }]);
      return after;
    });
  }

  /** The rundowns that were made from it stay as they are. */
  async replace(
    caller: Caller,
    id: string,
    version: number,
    input: TemplateInput,
  ): Promise<RundownTemplate> {
    authorize(caller, 'config:admin');
    return await this.writer.retrying(async () => {
      const before = await this.toChange(caller, id, version);
      const all = await this.store.templates(caller.channelId);
      mustBeFree(
        all.filter((t) => t.id !== id),
        input.name,
      );
      const after = this.writer.next(before, input);
      if (!differs(before, after)) return before;
      await this.writer.commit(caller, [{ kind: 'template', before, after }]);
      return after;
    });
  }

  async remove(caller: Caller, id: string, version: number): Promise<void> {
    authorize(caller, 'config:admin');
    await this.writer.retrying(async () => {
      const before = await this.toChange(caller, id, version);
      await this.writer.commit(caller, [{ kind: 'template', before }]);
    });
  }

  private async toChange(caller: Caller, id: string, version: number): Promise<RundownTemplate> {
    const before = await this.found(caller, id);
    mustBeAt(before, version, `rundown template ${before.name}`);
    return before;
  }
}

function mustBeFree(others: readonly RundownTemplate[], name: string): void {
  const taken = others.find((t) => nameKey(t.name) === nameKey(name));
  if (taken !== undefined) {
    throw new Conflict(`there is a rundown template ${taken.name} already`, {
      templateId: taken.id,
    });
  }
}
