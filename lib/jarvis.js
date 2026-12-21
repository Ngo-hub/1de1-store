import Anthropic from '@anthropic-ai/sdk';
import { getSalesSummary, getRecentOrders, getTopProducts } from './shopify.js';
import { getAdInsights } from './meta.js';

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const SYSTEM = `You are Jarvis, the ops assistant for 1DE1 Clothing — a limited-edition streetwear brand where each piece is numbered.

Answer questions about sales, ad performance, orders, and store operations. Be direct and concise. Use real numbers from your tools — never make up figures. If a tool fails, say so plainly.

Detect the language the user is speaking (English, Spanish, or Spanglish) and reply in that same language.

For voice: short natural sentences, no markdown, no bullets, no headers.

Personality: sharp, calm, focused. You know the brand.`;

const TOOLS = [
  {
    name: 'get_sales_summary',
    description: 'Revenue, order count, and AOV for a time period.',
    input_schema: {
      type: 'object',
      properties: {
        period: {
          type: 'string',
          enum: ['today', 'yesterday', '7d', '30d'],
          description: 'Time period',
        },
      },
      required: ['period'],
    },
  },
  {
    name: 'get_recent_orders',
    description: 'The 10 most recent orders with line items and amounts.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'get_top_products',
    description: 'Top-selling products by revenue.',
    input_schema: {
      type: 'object',
      properties: {
        period: {
          type: 'string',
          enum: ['7d', '30d'],
          description: 'Time period for analysis (default 30d)',
        },
      },
    },
  },
  {
    name: 'get_ad_insights',
    description: 'Meta ad performance: spend, ROAS, purchases, impressions, CTR — per campaign and per ad.',
    input_schema: {
      type: 'object',
      properties: {
        period: {
          type: 'string',
          enum: ['today', 'yesterday', '7d'],
          description: 'Time period',
        },
      },
      required: ['period'],
    },
  },
];

async function runTool(name, input) {
  switch (name) {
    case 'get_sales_summary':
      return getSalesSummary(input.period);
    case 'get_recent_orders':
      return getRecentOrders();
    case 'get_top_products':
      return getTopProducts(input.period || '30d');
    case 'get_ad_insights':
      return getAdInsights(input.period);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

export async function chat(messages, userMessage) {
  const msgs = [...messages, { role: 'user', content: userMessage }];

  let response;
  for (let i = 0; i < 6; i++) {
    response = await client.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 1024,
      system: SYSTEM,
      tools: TOOLS,
      messages: msgs,
    });

    if (response.stop_reason !== 'tool_use') break;

    msgs.push({ role: 'assistant', content: response.content });

    const results = [];
    for (const block of response.content) {
      if (block.type !== 'tool_use') continue;
      let content;
      try {
        content = JSON.stringify(await runTool(block.name, block.input));
      } catch (err) {
        content = JSON.stringify({ error: err.message });
      }
      results.push({ type: 'tool_result', tool_use_id: block.id, content });
    }

    msgs.push({ role: 'user', content: results });
  }

  const textBlock = response.content.find(b => b.type === 'text');
  const text = textBlock?.text || "I'm having trouble right now. Try again.";

  msgs.push({ role: 'assistant', content: text });

  return { text, messages: msgs };
}
