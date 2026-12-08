import * as core from './runtimeConfigCore.mjs';

export type AurumEnvironment = 'production' | 'staging' | 'development' | 'test';
export type NodeEnvironment = 'production' | 'development' | 'test';
export type DatabaseDriver = 'mysql' | 'sqlite';

export interface ValidatedMysqlConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  prodDatabase: string;
  stagingAllowlist: string[];
  poolSize: number;
  connectTimeoutMs: number;
}

export interface ValidatedRuntimeConfig {
  aurumEnv: AurumEnvironment;
  nodeEnv: NodeEnvironment;
  isProduction: boolean;
  isStaging: boolean;
  isProductionLike: boolean;
  isDevelopment: boolean;
  isTest: boolean;
  databaseDriver: DatabaseDriver;
  sqlitePermitted: boolean;
  mysql: ValidatedMysqlConfig;
}

export interface FailClosedSecurityFlags {
  isProduction: boolean;
  isStaging: boolean;
  isProductionLike: boolean;
  aurumEnv: AurumEnvironment | 'invalid';
  nodeEnv: NodeEnvironment | 'invalid';
  isValid: boolean;
}

export const KNOWN_PRODUCTION_DATABASES: Set<string> = core.KNOWN_PRODUCTION_DATABASES;
export const KNOWN_STAGING_DATABASES: Set<string> = core.KNOWN_STAGING_DATABASES;

export const parseDatabaseAllowlist = core.parseDatabaseAllowlist as (
  raw: string | undefined
) => string[];

export const isKnownProductionDatabaseName = core.isKnownProductionDatabaseName as (
  databaseName: string | undefined
) => boolean;

export const isKnownStagingDatabaseName = core.isKnownStagingDatabaseName as (
  databaseName: string | undefined
) => boolean;

export const validateRuntimeEnvironmentMatrix = core.validateRuntimeEnvironmentMatrix as (
  env: Record<string, string | undefined>
) => { aurumEnv: AurumEnvironment; nodeEnv: NodeEnvironment };

export const validateRuntimeConfig = core.validateRuntimeConfig as (
  env?: Record<string, string | undefined>
) => ValidatedRuntimeConfig;

export const initializeRuntimeConfig = core.initializeRuntimeConfig as (
  env?: Record<string, string | undefined>
) => ValidatedRuntimeConfig;

export const getValidatedRuntimeConfig = core.getValidatedRuntimeConfig as (
  env?: Record<string, string | undefined>
) => ValidatedRuntimeConfig;

export const clearCachedRuntimeConfigForTests =
  core.clearCachedRuntimeConfigForTests as () => void;

export const getFailClosedSecurityFlags = core.getFailClosedSecurityFlags as (
  env?: Record<string, string | undefined>
) => FailClosedSecurityFlags;

export const resolveDatabaseDriverOrThrow = core.resolveDatabaseDriverOrThrow as (
  env?: Record<string, string | undefined>
) => DatabaseDriver;

export const isStagingOrProductionEnv = core.isStagingOrProductionEnv as (
  env?: Record<string, string | undefined>
) => boolean;

export const validateViteEnvironment = core.validateViteEnvironment as (
  command: 'build' | 'serve',
  env?: Record<string, string | undefined>
) => void;

export const resolveAllowedHosts = core.resolveAllowedHosts as (
  env: Record<string, string | undefined>
) => string[];
