const str = (description: string) => ({ type: 'string', description });
const scalar = { type: ['string', 'number', 'boolean'] };
export const OPS = ['=', '<>', 'IN', 'CONTAINS', 'STARTS WITH', '>', '>=', '<', '<=', 'IS NULL', 'IS NOT NULL'];

const fn = (name: string, description: string, properties: Record<string, unknown>, required: string[]) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } },
});

const filterProps = {
  key: str('Property name, as listed in the menu.'),
  op: { type: 'string', enum: OPS },
  value: { description: 'Value to compare with; use a value shown in the menu. A key that holds text takes a string, even for digits. A list for IN. Omit for IS NULL / IS NOT NULL.', anyOf: [scalar, { type: 'array', items: scalar }] },
};

/** The tool set offered to the model. No tool takes query text. */
export function cursorTools(opts: { routes?: boolean } = {}): unknown[] {
  const tools = [
    fn('find', 'Look up nodes by name: companies, people, intermediaries, addresses. Not for property values such as countries, statuses, dates or ids. Returns every match with its id, label and degree.',
      { text: str('Name or words to look for.'), label: str('Optional node label.') }, ['text']),
    fn('start', 'Begin a walk from every node with a label; then filter by the property values the question gives.', { label: str('Node label.') }, ['label']),
    fn('focus', 'Begin a walk from one node, by node_id, taken from find.', { nodeId: { type: 'integer' } }, ['nodeId']),
    fn('look', 'Show the current position again: size, properties, values and hops available.', {}, []),
    fn('filter', 'Keep only current nodes whose property matches. IS NOT NULL keeps the nodes that have the property.', filterProps, ['key', 'op']),
    fn('hop', 'Follow a relationship type to its neighbours.',
      { type: str('Relationship type.'), dir: { type: 'string', enum: ['out', 'in'] }, label: str('Optional neighbour label.') }, ['type', 'dir']),
    fn('filter_rel', 'Keep only paths whose last relationship has a matching property.', filterProps, ['key', 'op']),
    fn('back', 'Undo the last step.', {}, []),
    fn('connect', 'Find short paths between two nodes, by node_id.',
      { from: { type: 'integer' }, to: { type: 'integer' }, maxHops: { type: 'integer' } }, ['from', 'to']),
    fn('answer', 'Finish. Say what to return from the current walk: {v} for whole nodes, {v, key} for a property, agg for counts; limit and orderBy only when the question asks for them. Variables are named in the walk, e.g. e1.',
      {
        return: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              v: str('Variable, e.g. e1.'),
              key: str('Property to return; omit for the node.'),
              agg: { type: 'string', enum: ['count', 'collect', 'min', 'max', 'sum', 'avg'] },
              distinct: { type: 'boolean' },
              as: str('Column name.'),
            },
            required: ['v'],
            additionalProperties: false,
          },
        },
        distinct: { type: 'boolean' },
        orderBy: { type: 'array', items: { type: 'object', properties: { item: { type: 'integer' }, desc: { type: 'boolean' } }, required: ['item'], additionalProperties: false } },
        limit: { type: 'integer' },
      }, ['return']),
  ];
  if (opts.routes) tools.push(fn('routes', 'Show routes that worked for similar questions before. A hint, not an answer.', {}, []));
  return tools;
}
