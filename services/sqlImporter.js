const dns = require('dns');
try { dns.setServers(['8.8.8.8', '1.1.1.1']); } catch (e) {}
dns.setDefaultResultOrder('ipv4first');

const customLookup = (hostname, options, callback) => {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  dns.resolve4(hostname, (err, addresses) => {
    if (!err && addresses && addresses.length > 0) {
      return callback(null, addresses[0], 4);
    }
    dns.lookup(hostname, options, callback);
  });
};

const { Client } = require('pg');

// Splits a PostgreSQL dump into individual statements while respecting
// quoted strings, dollar-quoted blocks, and comments.
function splitSqlStatements(sql) {
  const statements = [];
  let current = '';
  let i = 0;
  const len = sql.length;
  let state = 'normal';
  let dollarTag = '';
  let blockDepth = 0;
  let isEscapeString = false;

  const pushCurrent = () => {
    const trimmed = current.trim();
    if (trimmed) statements.push(trimmed);
    current = '';
  };

  while (i < len) {
    const ch = sql[i];
    const next = i + 1 < len ? sql[i + 1] : '';

    if (state === 'normal') {
      if (ch === '-' && next === '-') {
        state = 'lineComment';
        current += '--';
        i += 2;
        continue;
      }
      if (ch === '/' && next === '*') {
        state = 'blockComment';
        blockDepth = 1;
        current += '/*';
        i += 2;
        continue;
      }
      if (ch === "'") {
        const prev = i > 0 ? sql[i - 1] : '';
        const prevPrev = i > 1 ? sql[i - 2] : '';
        const isEscapePrefix = (prev === 'E' || prev === 'e') && !/[A-Za-z0-9_$]/.test(prevPrev);
        isEscapeString = isEscapePrefix;
        state = 'singleQuote';
        current += ch;
        i++;
        continue;
      }
      if (ch === '"') {
        state = 'doubleQuote';
        current += ch;
        i++;
        continue;
      }
      if (ch === '$') {
        const rest = sql.slice(i);
        const match = rest.match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/);
        if (match) {
          dollarTag = match[0];
          state = 'dollarQuote';
          current += dollarTag;
          i += dollarTag.length;
          continue;
        }
      }
      if (ch === ';') {
        current += ch;
        pushCurrent();
        i++;
        continue;
      }
      current += ch;
      i++;
      continue;
    }

    if (state === 'lineComment') {
      current += ch;
      if (ch === '\n') state = 'normal';
      i++;
      continue;
    }

    if (state === 'blockComment') {
      if (ch === '/' && next === '*') {
        blockDepth++;
        current += '/*';
        i += 2;
        continue;
      }
      if (ch === '*' && next === '/') {
        blockDepth--;
        current += '*/';
        i += 2;
        if (blockDepth === 0) state = 'normal';
        continue;
      }
      current += ch;
      i++;
      continue;
    }

    if (state === 'singleQuote') {
      if (isEscapeString && ch === '\\') {
        current += ch;
        if (i + 1 < len) {
          current += sql[i + 1];
          i += 2;
        } else {
          i++;
        }
        continue;
      }
      if (ch === "'") {
        if (next === "'") {
          current += "''";
          i += 2;
          continue;
        }
        state = 'normal';
        current += ch;
        i++;
        continue;
      }
      current += ch;
      i++;
      continue;
    }

    if (state === 'doubleQuote') {
      if (ch === '"') {
        if (next === '"') {
          current += '""';
          i += 2;
          continue;
        }
        state = 'normal';
        current += ch;
        i++;
        continue;
      }
      current += ch;
      i++;
      continue;
    }

    if (state === 'dollarQuote') {
      const idx = sql.indexOf(dollarTag, i);
      if (idx === -1) {
        current += sql.slice(i);
        i = len;
      } else {
        current += sql.slice(i, idx + dollarTag.length);
        i = idx + dollarTag.length;
      }
      state = 'normal';
      continue;
    }
  }

  if (current.trim()) {
    statements.push(current.trim());
  }

  return statements;
}

function isExecutableStatement(stmt) {
  const withoutLineComments = stmt.replace(/--[^\n]*/g, '');
  const withoutBlockComments = withoutLineComments.replace(/\/\*[\s\S]*?\*\//g, '');
  return withoutBlockComments.trim().length > 0;
}

function extractSchemas(sql) {
  const schemas = new Set();
  const regex = /CREATE\s+SCHEMA\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"((?:[^"]|"")+)"|([A-Za-z_][A-Za-z0-9_$]*))/gi;
  let match;
  while ((match = regex.exec(sql)) !== null) {
    const name = (match[1] || match[2] || '').replace(/""/g, '"');
    if (name) schemas.add(name);
  }
  return Array.from(schemas);
}

function previewStatement(stmt) {
  const singleLine = stmt.replace(/\s+/g, ' ').trim();
  return singleLine.length > 120 ? `${singleLine.slice(0, 120)}...` : singleLine;
}

async function importSql(connectionString, sql, options = {}) {
  if (!connectionString || typeof connectionString !== 'string' || !connectionString.trim()) {
    throw new Error('Valid target PostgreSQL connection URL is required');
  }
  if (!sql || typeof sql !== 'string' || !sql.trim()) {
    throw new Error('SQL content is required');
  }

  const statements = splitSqlStatements(sql).filter(isExecutableStatement);
  if (statements.length === 0) {
    throw new Error('SQL content contains no executable statements');
  }

  const startTime = Date.now();
  const client = new Client({
    connectionString: connectionString.trim(),
    ssl: { rejectUnauthorized: false },
    lookup: customLookup,
    keepAlive: true,
    connectionTimeoutMillis: 30000,
    query_timeout: 0
  });

  client.on('error', (err) => {
    console.warn('[SqlImporter client error]', err.message);
  });

  let connected = false;
  try {
    await client.connect();
    connected = true;

    const infoRes = await client.query('SELECT current_database() as db_name, current_user as user_name;');
    const dbInfo = infoRes.rows[0];

    await client.query('BEGIN');

    if (options.resetTarget) {
      const schemas = extractSchemas(sql);
      if (schemas.length > 0) {
        // Let the dump's own CREATE SCHEMA statements recreate the schemas.
        for (const schema of schemas) {
          const escaped = schema.replace(/"/g, '""');
          await client.query(`DROP SCHEMA IF EXISTS "${escaped}" CASCADE;`);
        }
      } else {
        await client.query('DROP SCHEMA IF EXISTS "public" CASCADE;');
        await client.query('CREATE SCHEMA "public";');
      }
    }

    for (let i = 0; i < statements.length; i++) {
      const stmt = statements[i];
      try {
        await client.query(stmt);
      } catch (stmtErr) {
        const wrapped = new Error(
          `Import failed at statement ${i + 1}/${statements.length}: ${stmtErr.message} (${previewStatement(stmt)})`
        );
        wrapped.cause = stmtErr;
        throw wrapped;
      }
    }

    await client.query('COMMIT');

    const durationMs = Date.now() - startTime;

    return {
      success: true,
      database: dbInfo.db_name,
      user: dbInfo.user_name,
      statementsExecuted: statements.length,
      durationMs
    };
  } catch (err) {
    if (connected) {
      try { await client.query('ROLLBACK'); } catch (e) {}
    }
    throw err;
  } finally {
    try { await client.end(); } catch (e) {}
  }
}

module.exports = {
  importSql,
  splitSqlStatements
};
