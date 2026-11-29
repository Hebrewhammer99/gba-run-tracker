// Optional AI Quick Log: turns a sentence like "caught a pidgey lv 3 on route 1
// named Birb, found a revive" into tracker actions, shown as a preview first.
// Calls go straight from the browser to the provider with the user's own key.
import { secrets } from './storage.js';

const ACTION_TYPES = ['catch', 'faint', 'revive', 'revive_found', 'level', 'note'];

// Every field is required so the schema stays strict; "" / 0 mean "not given".
const ACTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['actions'],
  properties: {
    actions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['type', 'name', 'species', 'level', 'location', 'count', 'origin', 'cause', 'text'],
        properties: {
          type: { type: 'string', enum: ACTION_TYPES },
          name: { type: 'string', description: 'Nickname of the Pokemon this is about, or ""' },
          species: { type: 'string', description: 'Species name, or ""' },
          level: { type: 'integer', description: 'Level, or 0 if not given' },
          location: { type: 'string', description: 'Route/area, or ""' },
          count: { type: 'integer', description: 'For revive_found: how many, else 0' },
          origin: { type: 'string', enum: ['caught', 'stolen', 'gift', ''] },
          cause: { type: 'string', description: 'For faint: what caused it, or ""' },
          text: { type: 'string', description: 'For note: the note text, else ""' },
        },
      },
    },
  },
};

function systemPrompt(run) {
  const mons = Object.values(run.mons).map((m) => `${m.nickname} (${m.status}${m.level ? `, Lv ${m.level}` : ''})`).join('; ') || 'none';
  return `You convert short play-log messages from a Pokemon FireRed challenge run into tracker actions.
Action types: catch (new Pokemon obtained; origin caught, stolen or gift), faint (a Pokemon died and goes to the Graveyard), revive (a Found Revive was used on a Graveyard Pokemon), revive_found (the player found Revive items), level (a Pokemon reached a level), note (anything else worth logging).
Use the nickname exactly as it appears in the current roster when the message refers to an existing Pokemon. For a new catch with no nickname, use the species name as the name.
Return only actions the message actually states. If nothing maps to an action, return a single note with the message text.
Current roster: ${mons}. Found Revives left: ${run.revives.found - run.revives.used}.`;
}

function normalise(actions) {
  return (actions || []).filter((a) => ACTION_TYPES.includes(a.type)).map((a) => {
    const out = { type: a.type };
    if (a.name) out.name = a.name;
    if (a.species) out.species = a.species;
    if (a.level) out.level = a.level;
    if (a.location) out.location = a.location;
    if (a.count) out.count = a.count;
    if (a.origin) out.origin = a.origin;
    if (a.cause) out.cause = a.cause;
    if (a.text) out.text = a.text;
    if (out.type === 'catch' && !out.name) out.name = out.species || 'Unknown';
    return out;
  });
}

let anthropicModule;
async function viaClaude(apiKey, run, message) {
  anthropicModule ??= await import('https://esm.sh/@anthropic-ai/sdk');
  const Anthropic = anthropicModule.default;
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
  const response = await client.beta.messages.create({
    model: 'claude-opus-5-5',
    max_tokens: 4000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: {
      effort: 'low',
      format: { type: 'json_schema', schema: ACTION_SCHEMA },
    },
    system: systemPrompt(run),
    messages: [{ role: 'user', content: message }],
  });
  if (response.stop_reason === 'refusal') throw new Error('Claude declined this message.');
  if (response.stop_reason === 'max_tokens') throw new Error('Response was cut off; try a shorter message.');
  const text = response.content.find((b) => b.type === 'text')?.text;
  if (!text) throw new Error('Empty response from Claude');
  return JSON.parse(text).actions;
}

function toGeminiSchema(schema) {
  const out = { type: schema.type.toUpperCase() };
  if (schema.enum) out.enum = schema.enum.filter((v) => v !== '');
  if (schema.description) out.description = schema.description;
  if (schema.properties) {
    out.properties = Object.fromEntries(Object.entries(schema.properties).map(([k, v]) => [k, toGeminiSchema(v)]));
    out.required = schema.required;
  }
  if (schema.items) out.items = toGeminiSchema(schema.items);
  if (schema.enum && out.enum.length !== schema.enum.length) out.nullable = true;
  return out;
}

async function viaGemini(apiKey, model, run, message) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt(run) }] },
      contents: [{ role: 'user', parts: [{ text: message }] }],
      generationConfig: { responseMimeType: 'application/json', responseSchema: toGeminiSchema(ACTION_SCHEMA) },
    }),
  });
  if (!res.ok) {
    const msg = await res.json().then((j) => j.error?.message).catch(() => res.statusText);
    throw new Error(`Gemini ${res.status}: ${msg}`);
  }
  const data = await res.json();
  const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text).join('') || '';
  if (!text) throw new Error('Empty response from Gemini');
  return JSON.parse(text).actions;
}

/** Returns a list of proposed actions (not yet applied). */
export async function parseQuickLog({ provider, geminiModel }, run, message) {
  if (provider === 'claude') {
    const key = secrets.get('anthropic');
    if (!key) throw new Error('Add your Anthropic API key in Settings.');
    return normalise(await viaClaude(key, run, message));
  }
  if (provider === 'gemini') {
    const key = secrets.get('gemini');
    if (!key) throw new Error('Add your Gemini API key in Settings.');
    return normalise(await viaGemini(key, geminiModel || 'gemini-2.5-flash', run, message));
  }
  return [{ type: 'note', text: message }];
}

export function describe(a) {
  switch (a.type) {
    case 'catch': return `${a.origin === 'stolen' ? 'Steal' : a.origin === 'gift' ? 'Receive' : 'Catch'} ${a.name}${a.species && a.species !== a.name ? ` (${a.species})` : ''}${a.level ? `, Lv ${a.level}` : ''}${a.location ? ` at ${a.location}` : ''}`;
    case 'faint': return `${a.name} → Graveyard${a.cause ? ` (${a.cause})` : ''}`;
    case 'revive': return `Use a Found Revive on ${a.name}`;
    case 'revive_found': return `Found ${a.count || 1} Revive(s)`;
    case 'level': return `${a.name} reached Lv ${a.level}`;
    case 'note': return `Note: ${a.text}`;
    default: return JSON.stringify(a);
  }
}
