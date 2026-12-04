import { describe, expect, it } from 'vitest';
import { testContext } from './helpers/context.js';

// Rules from the OpenAI and Claude directory reviews and from model compatibility (OpenAI strict mode, Gemini).
const tools = testContext().registry.list();
const FORBIDDEN_SCHEMA_KEYS = ['anyOf', 'oneOf', 'allOf', 'not', '$ref', '$defs', 'definitions', 'if', 'then', 'else'];
const SELECTOR_PARAMS = ['action', 'operation', 'mode', 'resource', 'command'];

function walk(node: unknown, visit: (key: string, value: unknown) => void): void {
  if (Array.isArray(node)) return node.forEach((item) => walk(item, visit));
  if (!node || typeof node !== 'object') return;
  for (const [key, value] of Object.entries(node)) {
    visit(key, value);
    walk(value, visit);
  }
}

describe.each(tools.map((tool) => [tool.name, tool] as const))('%s', (_name, tool) => {
  it('has a snake_case smartui_ name within 64 characters', () => {
    expect(tool.name).toMatch(/^smartui_[a-z]+(_[a-z]+)+$/);
    expect(tool.name.length).toBeLessThanOrEqual(64);
  });

  it('has a title and a real description', () => {
    expect(tool.title.length).toBeGreaterThan(5);
    expect(tool.annotations.title).toBe(tool.title);
    expect(tool.description.length).toBeGreaterThanOrEqual(60);
  });

  it('sets all four hints as booleans, and never read-only and destructive together', () => {
    const { readOnlyHint, destructiveHint, idempotentHint, openWorldHint } = tool.annotations;
    for (const hint of [readOnlyHint, destructiveHint, idempotentHint, openWorldHint]) expect(typeof hint).toBe('boolean');
    expect(readOnlyHint && destructiveHint).toBe(false);
  });

  it('describes read-only tools as read-only', () => {
    if (tool.annotations.readOnlyHint) expect(tool.description).toMatch(/Read-only\.$/);
  });

  it('has a flat, closed input schema', () => {
    expect(tool.inputSchema.type).toBe('object');
    expect(tool.inputSchema.additionalProperties).toBe(false);
    walk(tool.inputSchema, (key, value) => {
      expect(FORBIDDEN_SCHEMA_KEYS).not.toContain(key);
      if (key === 'type') expect(typeof value).toBe('string');
    });
  });

  it('describes every input field and picks no operation by parameter', () => {
    const properties = tool.inputSchema.properties as Record<string, { description?: string }>;
    for (const [field, schema] of Object.entries(properties)) {
      // One tool per kind of change. Two tools pick with a parameter: adding and removing a region are the same
      // change in two directions, and the actions on a build's AI summary are kept in one tool to hold the count down.
      const picksByAction = tool.name === 'smartui_edit_region' || tool.name === 'smartui_ai_summary_action';
      if (!(picksByAction && field === 'action')) expect(SELECTOR_PARAMS).not.toContain(field);
      expect(schema.description, `${field} has no description`).toBeTruthy();
    }
  });
});
