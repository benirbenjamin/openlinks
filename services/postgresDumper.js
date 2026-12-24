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

const crypto = require('crypto');
const { Client, Pool } = require('pg');

// Backups are kept in memory so the exporter works on read-only/serverless filesystems.
const backupStore = new Map();
const BACKUP_TTL_MS = 30 * 60 * 1000;

function pruneBackups() {
  const now = Date.now();
  for (const [token, entry] of backupStore.entries()) {
    if (now - entry.createdAt > BACKUP_TTL_MS) {
      backupStore.delete(token);
    }
  }
}

function storeBackup(token, sql, fileName) {
  pruneBackups();
  backupStore.set(token, { sql, fileName, createdAt: Date.now() });
}

function getStoredBackup(token) {
  if (!/^[a-f0-9]{32}$/i.test(String(token || ''))) {
    return null;
  }
  pruneBackups();
  return backupStore.get(token) || null;
}

function formatPgArray(arr) {
  const parts = arr.map(item => {
    if (item === null || item === undefined) return 'NULL';
    if (Array.isArray(item)) return formatPgArray(item);
    if (typeof item === 'boolean') return item ? 't' : 'f';
    if (item instanceof Date) {
      const s = item.toISOString().replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      return `"${s}"`;
    }
    if (typeof item === 'object') {
      const s = JSON.stringify(item).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      return `"${s}"`;
    }
    const s = String(item).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `"${s}"`;
  });
  return `{${parts.join(',')}}`;
}

function escapeSqlValue(val, columnType = '') {
  if (val === null || val === undefined) {
    return 'NULL';
  }
  const normalizedType = String(columnType || '').toLowerCase();
  if (/\bjsonb?\b/.test(normalizedType) && !normalizedType.includes('[]')) {
    return `'${JSON.stringify(val).replace(/'/g, "''")}'`;
  }
  if (typeof val === 'boolean') {
    return val ? 'TRUE' : 'FALSE';
  }
  if (typeof val === 'number') {
    return isFinite(val) ? val.toString() : 'NULL';
  }
  if (val instanceof Date) {
    return `'${val.toISOString()}'`;
  }
  if (Buffer.isBuffer(val)) {
    return `decode('${val.toString('base64')}', 'base64')`;
  }
  if (Array.isArray(val)) {
    const literal = formatPgArray(val).replace(/'/g, "''");
    return `'${literal}'`;
  }
  if (typeof val === 'object') {
    const jsonStr = JSON.stringify(val);
    return `'${jsonStr.replace(/'/g, "''")}'`;
  }
  const str = String(val);
  return `'${str.replace(/'/g, "''")}'`;
}

async function inspectDatabase(connectionString) {
  if (!connectionString || typeof connectionString !== 'string') {
    throw new Error('Valid PostgreSQL connection URL is required');
  }

  const client = new Client({
    connectionString: connectionString.trim(),
    ssl: { rejectUnauthorized: false },
    lookup: customLookup,
    keepAlive: true,
    connectionTimeoutMillis: 20000
  });

  client.on('error', (err) => {
    console.warn('[PostgresDumper inspect client error]', err.message);
  });

  try {
    await client.connect();

    const infoRes = await client.query('SELECT current_database() as db_name, current_user as user_name, version();');
    const dbInfo = infoRes.rows[0];

    const schemasRes = await client.query(`
      SELECT schema_name 
      FROM information_schema.schemata 
      WHERE schema_name NOT IN ('information_schema', 'pg_catalog', 'pg_toast')
      ORDER BY schema_name;
    `);

    const tablesRes = await client.query(`
      SELECT 
        n.nspname AS table_schema,
        c.relname AS table_name,
        COALESCE(s.n_live_tup, GREATEST(c.reltuples::bigint, 0)) AS row_count
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_stat_user_tables s ON s.schemaname = n.nspname AND s.relname = c.relname
      WHERE n.nspname NOT IN ('information_schema', 'pg_catalog', 'pg_toast')
        AND c.relkind = 'r'
      ORDER BY n.nspname, c.relname;
    `);

    const tables = [];
    let totalRows = 0;

    for (const t of tablesRes.rows) {
      const rowCount = Math.max(0, parseInt(t.row_count, 10) || 0);
      totalRows += rowCount;
      tables.push({
        schema: t.table_schema,
        name: t.table_name,
        fullName: `${t.table_schema}.${t.table_name}`,
        rowCount
      });
    }

    await client.end();

    return {
      success: true,
      database: dbInfo.db_name,
      user: dbInfo.user_name,
      version: dbInfo.version,
      schemas: schemasRes.rows.map(r => r.schema_name),
      totalTables: tables.length,
      totalRows,
      tables
    };
  } catch (err) {
    try { await client.end(); } catch (e) {}
    throw new Error(`Database connection failed: ${err.message}`);
  }
}

async function generateBackup(connectionString, options = {}, onProgress = null) {
  if (!connectionString || typeof connectionString !== 'string') {
    throw new Error('Valid PostgreSQL connection URL is required');
  }

  const token = crypto.randomBytes(16).toString('hex');
  const startTime = Date.now();
  const notify = (msg, pct) => {
    if (typeof onProgress === 'function') onProgress({ message: msg, percent: pct });
  };

  notify('Connecting to database...', 5);

  const client = new Client({
    connectionString: connectionString.trim(),
    ssl: { rejectUnauthorized: false },
    lookup: customLookup,
    keepAlive: true,
    connectionTimeoutMillis: 30000,
    query_timeout: 0
  });

  client.on('error', (err) => {
    console.warn('[PostgresDumper export client error]', err.message);
  });

  try {
    await client.connect();
    // Empty search_path makes pg_get_expr / pg_get_constraintdef fully qualify names
    await client.query("SET search_path = '';");
    notify('Connected! Analyzing schemas, sequences, and enums...', 10);

    const infoRes = await client.query('SELECT current_database() as db_name, current_user as user_name, version();');
    const dbName = infoRes.rows[0].db_name;
    const sanitizedDbName = dbName.replace(/[^a-zA-Z0-9_-]/g, '_');
    const timestampStr = new Date().toISOString().replace(/[:.]/g, '-');
    const fileName = `backup_${sanitizedDbName}_${timestampStr}.sql`;

    const chunks = [];
    const writeLine = (line = '') => {
      chunks.push(line + '\n');
    };

    writeLine(`--`);
    writeLine(`-- PostgreSQL database dump`);
    writeLine(`-- Generated by BenixSpaceTools (tools.benix.space)`);
    writeLine(`-- Source Database: ${dbName}`);
    writeLine(`-- Date: ${new Date().toISOString()}`);
    writeLine(`--`);
    writeLine(``);
    writeLine(`SET statement_timeout = 0;`);
    writeLine(`SET lock_timeout = 0;`);
    writeLine(`SET idle_in_transaction_session_timeout = 0;`);
    writeLine(`SET client_encoding = 'UTF8';`);
    writeLine(`SET standard_conforming_strings = on;`);
    writeLine(`SELECT pg_catalog.set_config('search_path', '', false);`);
    writeLine(`SET check_function_bodies = false;`);
    writeLine(`SET xmloption = content;`);
    writeLine(`SET client_min_messages = warning;`);
    writeLine(`SET row_security = off;`);
    writeLine(``);

    // 1. Schemas
    const schemasRes = await client.query(`
      SELECT schema_name 
      FROM information_schema.schemata 
      WHERE schema_name NOT IN ('information_schema', 'pg_catalog', 'pg_toast')
      ORDER BY schema_name;
    `);
    for (const s of schemasRes.rows) {
      writeLine(`CREATE SCHEMA IF NOT EXISTS "${s.schema_name}";`);
    }
    writeLine(``);

    // 2. Extensions
    const extRes = await client.query(`
      SELECT extname FROM pg_extension WHERE extname NOT IN ('plpgsql');
    `);
    for (const e of extRes.rows) {
      writeLine(`CREATE EXTENSION IF NOT EXISTS "${e.extname}" WITH SCHEMA "public";`);
    }
    if (extRes.rows.length > 0) writeLine(``);

    // 3. Custom Types / Enums
    const enumRes = await client.query(`
      SELECT n.nspname as schema_name, t.typname, array_agg(e.enumlabel ORDER BY e.enumsortorder) as values
      FROM pg_type t 
      JOIN pg_enum e ON t.oid = e.enumtypid 
      JOIN pg_namespace n ON n.oid = t.typnamespace 
      WHERE n.nspname NOT IN ('information_schema', 'pg_catalog')
      GROUP BY n.nspname, t.typname;
    `);
    for (const en of enumRes.rows) {
      const vals = en.values.map(v => `'${v.replace(/'/g, "''")}'`).join(', ');
      writeLine(`CREATE TYPE "${en.schema_name}"."${en.typname}" AS ENUM (${vals});`);
    }
    if (enumRes.rows.length > 0) writeLine(``);

    // 4. Sequences
    const seqRes = await client.query(`
      SELECT sequence_schema, sequence_name 
      FROM information_schema.sequences 
      WHERE sequence_schema NOT IN ('information_schema', 'pg_catalog');
    `);
    for (const seq of seqRes.rows) {
      writeLine(`CREATE SEQUENCE IF NOT EXISTS "${seq.sequence_schema}"."${seq.sequence_name}";`);
    }
    if (seqRes.rows.length > 0) writeLine(``);

    notify('Extracting table schemas and column definitions...', 20);

    // 5. Columns & Tables
    const allColsRes = await client.query(`
      SELECT 
        n.nspname AS schema_name,
        c.relname AS table_name,
        a.attname AS column_name,
        pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
        a.attnotnull AS not_null,
        pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS default_value
      FROM pg_catalog.pg_attribute a
      JOIN pg_catalog.pg_class c ON a.attrelid = c.oid
      JOIN pg_catalog.pg_namespace n ON c.relnamespace = n.oid
      LEFT JOIN pg_catalog.pg_attrdef d ON (a.attrelid, a.attnum) = (d.adrelid, d.adnum)
      WHERE n.nspname NOT IN ('information_schema', 'pg_catalog') 
        AND c.relkind = 'r' 
        AND a.attnum > 0 
        AND NOT a.attisdropped
      ORDER BY n.nspname, c.relname, a.attnum;
    `);

    const tablesMap = new Map();
    for (const row of allColsRes.rows) {
      const key = `"${row.schema_name}"."${row.table_name}"`;
      if (!tablesMap.has(key)) {
        tablesMap.set(key, { schema: row.schema_name, table: row.table_name, cols: [] });
      }
      tablesMap.get(key).cols.push(row);
    }

    for (const [key, t] of tablesMap.entries()) {
      const colDefs = t.cols.map(col => {
        let def = `    "${col.column_name}" ${col.data_type}`;
        if (col.not_null) def += ' NOT NULL';
        if (col.default_value) def += ` DEFAULT ${col.default_value}`;
        return def;
      });

      writeLine(`-- Table: ${key}`);
      writeLine(`CREATE TABLE IF NOT EXISTS ${key} (`);
      writeLine(colDefs.join(',\n'));
      writeLine(`);`);
      writeLine(``);
    }

    notify('Extracting Primary Key & Unique Constraints...', 35);

    // 6. Constraints: Primary Key, Unique, and Check Constraints
    const allConstraintsRes = await client.query(`
      SELECT 
        n.nspname as schema_name,
        t.relname as table_name,
        c.conname,
        c.contype,
        pg_catalog.pg_get_constraintdef(c.oid, true) as def
      FROM pg_catalog.pg_constraint c
      JOIN pg_class t ON c.conrelid = t.oid
      JOIN pg_namespace n ON t.relnamespace = n.oid
      WHERE n.nspname NOT IN ('information_schema', 'pg_catalog')
      ORDER BY c.contype = 'p' DESC, c.conname;
    `);

    const pkAndUnique = allConstraintsRes.rows.filter(c => c.contype === 'p' || c.contype === 'u');
    const foreignKeys = allConstraintsRes.rows.filter(c => c.contype === 'f');
    const checkConstraints = allConstraintsRes.rows.filter(c => c.contype === 'c');

    writeLine(`-- Primary Key, Unique, and Check Constraints`);
    for (const c of pkAndUnique.concat(checkConstraints)) {
      writeLine(`ALTER TABLE ONLY "${c.schema_name}"."${c.table_name}" ADD CONSTRAINT "${c.conname}" ${c.def};`);
    }
    writeLine(``);

    // 7. Table Data
    writeLine(`--`);
    writeLine(`-- Data for tables`);
    writeLine(`--`);
    writeLine(``);

    let totalRecords = 0;
    const tableKeys = Array.from(tablesMap.keys());
    const totalTablesCount = tableKeys.length;

    // Fetch table data in parallel (bounded) while keeping SQL output deterministic.
    const tableOutput = new Array(totalTablesCount);
    let nextToFlush = 0;
    const flushReadyTables = () => {
      while (nextToFlush < totalTablesCount && tableOutput[nextToFlush] !== undefined) {
        const entry = tableOutput[nextToFlush];
        tableOutput[nextToFlush] = null;
        nextToFlush++;
        totalRecords += entry.count;
        if (entry.sql) {
          writeLine(entry.sql);
        }
      }
    };

    if (totalTablesCount > 0) {
      const dataPool = new Pool({
        connectionString: connectionString.trim(),
        ssl: { rejectUnauthorized: false },
        lookup: customLookup,
        keepAlive: true,
        max: 4,
        idleTimeoutMillis: 10000,
        connectionTimeoutMillis: 30000
      });
      dataPool.on('error', (err) => {
        console.warn('[PostgresDumper data pool error]', err.message);
      });

      let nextTableIndex = 0;
      let completedTables = 0;
      const worker = async () => {
        while (true) {
          const idx = nextTableIndex++;
          if (idx >= totalTablesCount) return;
          const key = tableKeys[idx];
          try {
            const dataRes = await dataPool.query(`SELECT * FROM ${key};`);
            const count = dataRes.rows.length;
            let tableSql = '';
            if (count > 0) {
              const parts = [`-- Data for table ${key} (${count} rows)`];
              const cols = Object.keys(dataRes.rows[0]);
              const quotedCols = cols.map(c => `"${c}"`).join(', ');
              const tableMeta = tablesMap.get(key);
              const colTypes = {};
              if (tableMeta) {
                for (const col of tableMeta.cols) {
                  colTypes[col.column_name] = col.data_type;
                }
              }

              // Keep INSERT statements small enough for chunked browser uploads
              const MAX_INSERT_BYTES = 512 * 1024;
              const MAX_INSERT_ROWS = 100;
              let batchTuples = [];
              let batchBytes = 0;
              const flushBatch = () => {
                if (batchTuples.length === 0) return;
                parts.push(`INSERT INTO ${key} (${quotedCols}) VALUES \n${batchTuples.join(',\n')};`);
                batchTuples = [];
                batchBytes = 0;
              };

              for (const row of dataRes.rows) {
                const tuple = `(${cols.map(c => escapeSqlValue(row[c], colTypes[c])).join(', ')})`;
                const tupleBytes = Buffer.byteLength(tuple, 'utf8') + 2;
                if (batchTuples.length > 0 && (batchTuples.length >= MAX_INSERT_ROWS || batchBytes + tupleBytes > MAX_INSERT_BYTES)) {
                  flushBatch();
                }
                batchTuples.push(tuple);
                batchBytes += tupleBytes;
              }
              flushBatch();
              parts.push('');
              tableSql = parts.join('\n');
            }
            tableOutput[idx] = { sql: tableSql, count };
          } catch (tableErr) {
            throw new Error(`Failed to export data from ${key}: ${tableErr.message}`);
          }
          completedTables++;
          const pct = Math.floor(40 + ((completedTables / totalTablesCount) * 45));
          notify(`Exported ${key} (${completedTables}/${totalTablesCount})`, pct);
          flushReadyTables();
        }
      };

      try {
        const workerCount = Math.min(4, totalTablesCount);
        await Promise.all(Array.from({ length: workerCount }, () => worker()));
      } finally {
        await dataPool.end().catch(() => {});
      }
    }

    notify('Extracting indexes and foreign key relationships...', 90);

    // 8. Indexes
    const indexRes = await client.query(`
      SELECT schemaname, tablename, indexname, indexdef
      FROM pg_indexes
      WHERE schemaname NOT IN ('information_schema', 'pg_catalog')
      ORDER BY schemaname, tablename, indexname;
    `);

    const constraintNames = new Set(allConstraintsRes.rows.map(r => r.conname));
    const nonConstraintIndexes = indexRes.rows.filter(idx => !constraintNames.has(idx.indexname));

    if (nonConstraintIndexes.length > 0) {
      writeLine(`-- Secondary Indexes`);
      for (const idx of nonConstraintIndexes) {
        writeLine(`${idx.indexdef};`);
      }
      writeLine(``);
    }

    // 9. Foreign Keys
    if (foreignKeys.length > 0) {
      writeLine(`-- Foreign Key Constraints`);
      for (const fk of foreignKeys) {
        writeLine(`ALTER TABLE ONLY "${fk.schema_name}"."${fk.table_name}" ADD CONSTRAINT "${fk.conname}" ${fk.def};`);
      }
      writeLine(``);
    }

    // 10. Sequence syncs
    for (const seq of seqRes.rows) {
      try {
        const stateRes = await client.query(`SELECT last_value, is_called FROM "${seq.sequence_schema}"."${seq.sequence_name}";`);
        if (stateRes.rows.length > 0) {
          const s = stateRes.rows[0];
          writeLine(`SELECT pg_catalog.setval('"${seq.sequence_schema}"."${seq.sequence_name}"', ${s.last_value}, ${s.is_called});`);
        }
      } catch (e) {}
    }

    writeLine(`-- Dump completed on ${new Date().toISOString()}`);

    notify('Finalizing SQL content...', 96);

    const sql = chunks.join('');
    const fileSizeBytes = Buffer.byteLength(sql, 'utf8');
    const durationMs = Date.now() - startTime;

    await client.end();

    storeBackup(token, sql, fileName);

    notify('Backup ready for download!', 100);

    return {
      success: true,
      token,
      fileName,
      sql,
      fileSizeBytes,
      fileSizeFormatted: `${(fileSizeBytes / 1024).toFixed(2)} KB`,
      totalTables: totalTablesCount,
      totalRows: totalRecords,
      durationMs,
      dbName,
      dbHost: (() => {
        try {
          return new URL(connectionString.replace(/^postgres(ql)?:/i, 'http:')).hostname || 'database-host';
        } catch (e) {
          const m = connectionString.match(/@([^:/]+)/);
          return m ? m[1] : 'database-host';
        }
      })()
    };
  } catch (err) {
    try { await client.end(); } catch (e) {}
    throw new Error(`Backup failed: ${err.message}`);
  }
}

module.exports = {
  inspectDatabase,
  generateBackup,
  getStoredBackup
};
