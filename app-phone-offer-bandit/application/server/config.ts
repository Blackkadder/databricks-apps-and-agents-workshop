/**
 * Runtime configuration from environment variables.
 *
 * Catalog and schema names cannot be bound as SQL parameters, so they are validated against a strict
 * identifier pattern and backtick-quoted before they go into statement text. All values that come from
 * requests are bound as named parameters.
 */

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,254}$/;

export function quoteIdentifier(name: string, label: string): string {
  if (!IDENTIFIER.test(name)) {
    throw new Error(`${label} "${name}" is not a valid Unity Catalog identifier (letters, digits, underscore)`);
  }
  return `\`${name}\``;
}

export interface AppConfig {
  catalog: string;
  schema: string;
  /** Fully qualified, quoted Delta table names. */
  tables: {
    banditRecommendations: string;
    decisionLog: string;
  };
  // "Today" (defer validation, due badges) uses each country's zone from shared/states.ts COUNTRIES.
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const catalog = env.UC_CATALOG?.trim() || 'main';
  const schema = env.UC_SCHEMA?.trim() || 'offer_bandit';
  const prefix = `${quoteIdentifier(catalog, 'UC_CATALOG')}.${quoteIdentifier(schema, 'UC_SCHEMA')}`;
  return {
    catalog,
    schema,
    tables: {
      banditRecommendations: `${prefix}.\`bandit_recommendations\``,
      decisionLog: `${prefix}.\`decision_log\``,
    },
  };
}
