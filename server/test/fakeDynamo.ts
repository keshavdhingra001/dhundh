// In-memory stand-in for DynamoDBDocumentClient that honours the two condition expressions the store uses.
import type { DocClientLike } from '../src/store.js';

export class FakeDocClient implements DocClientLike {
  items = new Map<string, Record<string, any>>();
  calls: string[] = [];
  /** Called before each Put is evaluated; lets a test simulate a concurrent writer. */
  beforePut?: (item: Record<string, any>, n: number) => void;
  private puts = 0;

  async send(cmd: any): Promise<any> {
    const kind = cmd.constructor.name as string;
    const input = structuredClone(cmd.input);
    this.calls.push(kind);
    await Promise.resolve(); // force interleaving like a real network call
    if (kind === 'GetCommand') {
      const it = this.items.get(input.Key.cellId);
      return { Item: it ? structuredClone(it) : undefined };
    }
    if (kind === 'PutCommand') {
      this.beforePut?.(input.Item, ++this.puts);
      const cur = this.items.get(input.Item.cellId);
      const cond: string | undefined = input.ConditionExpression;
      let ok = true;
      if (cond === 'attribute_not_exists(cellId)') ok = !cur;
      else if (cond === '#v = :expected') ok = !!cur && cur.version === input.ExpressionAttributeValues[':expected'];
      else if (cond) throw new Error(`fake: unsupported condition ${cond}`);
      if (!ok) throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
      this.items.set(input.Item.cellId, structuredClone(input.Item));
      return {};
    }
    if (kind === 'ScanCommand') {
      const all = [...this.items.values()].sort((a, b) => a.cellId.localeCompare(b.cellId));
      const start = input.ExclusiveStartKey ? all.findIndex((x) => x.cellId === input.ExclusiveStartKey.cellId) + 1 : 0;
      const page = all.slice(start, start + 2); // tiny pages to exercise pagination
      const last = start + 2 < all.length ? { cellId: page[page.length - 1].cellId } : undefined;
      return { Items: page.map((x) => ({ record: x.record })), LastEvaluatedKey: last };
    }
    throw new Error(`fake: unsupported command ${kind}`);
  }
}
