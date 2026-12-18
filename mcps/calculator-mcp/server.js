import express from 'express';
import cors from 'cors';

const PORT = Number(process.env.MCP_CALC_PORT || 4020);
const app = express();

app.use(cors());
app.use(express.json());

/**
 * Safe recursive-descent arithmetic evaluator (no eval/Function).
 * Supports +, -, *, /, parentheses, and decimals.
 */
function safeEvaluateMath(expr) {
  const tokens = String(expr || '').replace(/\s+/g, '').match(/\d+(?:\.\d+)?|[+\-*/()]/g);
  if (!tokens || tokens.join('') !== String(expr || '').replace(/\s+/g, '')) {
    throw new Error('Invalid math expression. Only numbers and + - * / ( ) are allowed.');
  }

  let pos = 0;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  function parseExpr() {
    let val = parseTerm();
    while (peek() === '+' || peek() === '-') {
      const op = consume();
      const right = parseTerm();
      val = op === '+' ? val + right : val - right;
    }
    return val;
  }

  function parseTerm() {
    let val = parseFactor();
    while (peek() === '*' || peek() === '/') {
      const op = consume();
      const right = parseFactor();
      if (op === '/' && right === 0) throw new Error('Division by zero');
      val = op === '*' ? val * right : val / right;
    }
    return val;
  }

  function parseFactor() {
    const tok = peek();
    if (tok === '(') {
      consume();
      const val = parseExpr();
      if (consume() !== ')') throw new Error('Mismatched parentheses');
      return val;
    }
    if (tok === '-') {
      consume();
      return -parseFactor();
    }
    const num = Number(consume());
    if (Number.isNaN(num)) throw new Error('Unexpected token');
    return num;
  }

  const result = parseExpr();
  if (pos !== tokens.length) throw new Error('Unexpected trailing input');
  return result;
}

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'calculator-mcp', port: PORT, tools: ['calculate'] });
});

app.get('/mcp/tools', (_req, res) => {
  res.json({
    tools: [
      {
        name: 'calculate',
        description: 'Evaluates basic arithmetic expressions (+, -, *, /, parentheses)',
        inputSchema: {
          type: 'object',
          properties: { expression: { type: 'string' } },
          required: ['expression'],
        },
      },
    ],
  });
});

app.post('/mcp/tools/call', (req, res) => {
  const { name, arguments: args = {} } = req.body || {};
  if (name !== 'calculate') {
    return res.status(404).json({ error: { message: `Unknown MCP tool "${name}"` } });
  }
  try {
    const result = safeEvaluateMath(args.expression);
    return res.json({
      tool: 'calculate',
      expression: args.expression,
      result,
      content: [{ type: 'text', text: `${args.expression} = ${result}` }],
    });
  } catch (err) {
    return res.status(400).json({ error: { message: err.message } });
  }
});

app.listen(PORT, () => {
  console.log(`🧮 calculator-mcp listening on http://localhost:${PORT}`);
});
