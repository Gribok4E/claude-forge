'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('../../helpers/repo');

const SECRETS_ID = 'shop-api-dev-secrets';
const SQL_PW = 'S3cret' + '!Value';
const REDIS_PW = 'Redis' + 'Secret1';
const API_KEY = 'sk_' + 'live_' + 'FAKEFAKEFAKE';
const ENV_PW = 'pw' + '12345';
const PROD_PW = 'prod' + 'pw';
const LOCAL_PW = 'Local_' + 'pw_1';
const VAULT_PW = 'Vault' + 'Pw77';

/** Values that must never show up in the output or in a ledger event. */
const SECRETS = ['S3cret', REDIS_PW, 'sk_live', ENV_PW, PROD_PW, LOCAL_PW, 'guest', VAULT_PW, 'vaultuser'];

const FILES = {
  '.gitignore': 'node_modules/\n.env\nbin/\n',
  '.env': [
    `DATABASE_URL=postgres://shop:${ENV_PW}@db:5432/shop`,
    'REDIS_HOST=10.0.0.5',
    'QUEUE_URL=amqp://guest:guest@rabbit:5672/',
    'API_BASE_URL=${API_BASE_URL}',
    '',
  ].join('\n'),
  '.env.production': `DATABASE_URL=postgres://shop:${PROD_PW}@pg.prod.example.net:5432/shop\n`,
  '.env.example': 'DATABASE_URL=postgres://user:password@your-db-host:5432/shop\n',
  'docker-compose.yml': [
    'services:',
    '  db:',
    '    image: postgres:17.2',
    '    ports:',
    '      - "127.0.0.1:${DB_PORT:-15432}:5432"',
    '  rabbit:',
    '    image: rabbitmq:4.0',
    '    container_name: shop-rabbit',
    '  api:',
    '    build: .',
    '    environment:',
    '      - DB_HOST=db',
    '      - AUDIT_ENDPOINT=http://audit.corp.example:8080/events',
    '',
  ].join('\n'),
  'web/package.json': [
    '{ "name": "web", "homepage": "https://github.com/acme/web", "repository": "https://github.com/acme/web",',
    '  "proxy": "http://localhost:5001", "scripts": { "e2e": "E2E_BASE_URL=http://127.0.0.1:4173 playwright test" } }',
    '',
  ].join('\n'),
  'deploy/appsettings.json': '{ "ConnectionStrings": { "Default": "Server=10.20.30.40;Database=Shop" } }\n',
  'node_modules/x/.env': 'DATABASE_URL=postgres://x:y@evil.example.net/db\n',
  'tests/Shop.Tests/e2e.runsettings': [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<RunSettings>',
    '  <TestRunParameters>',
    '    <Parameter name="webAppUrl" value="https://staging.shop.example.net" />',
    '  </TestRunParameters>',
    '</RunSettings>',
    '',
  ].join('\n'),
  'src/Shop.Api/Shop.Api.csproj': [
    '<Project Sdk="Microsoft.NET.Sdk.Web">',
    '  <PropertyGroup>',
    `    <UserSecretsId>${SECRETS_ID}</UserSecretsId>`,
    '  </PropertyGroup>',
    '</Project>',
    '',
  ].join('\n'),
  'src/Shop.Api/appsettings.json': [
    '{',
    '  // base settings',
    '  "Logging": { "LogLevel": { "Default": "Information" } },',
    '  "AllowedHosts": "*",',
    '  "ConnectionStrings": {',
    `    "Default": "Server=tcp:shop-prod.database.windows.net,1433;Initial Catalog=Shop;User ID=app;Password=${SQL_PW};Encrypt=True",`,
    `    "Cache": "cache01:6379,password=${REDIS_PW},ssl=False"`,
    '  },',
    `  "Payments": { "BaseUrl": "https://api.payments.example.net/v2", "ApiKey": "${API_KEY}" },`,
    '  "Smtp": { "Host": "${SMTP_HOST}", "Port": 25 }',
    '}',
    '',
  ].join('\n'),
  'src/Shop.Api/appsettings.Development.json': [
    '{',
    '  "ConnectionStrings": {',
    `    "Default": "Server=localhost,14330;Database=Shop_Dev;User ID=sa;Password=${LOCAL_PW};TrustServerCertificate=True",`,
    '    "Reports": "Data Source=(localdb)\\\\MSSQLLocalDB;Initial Catalog=Reports",',
    '    "Lite": "Data Source=app.db"',
    '  },',
    '  "Otlp": { "Endpoint": "http://localhost:4317" }',
    '}',
    '',
  ].join('\n'),
  'src/Shop.Api/appsettings.Production.json': '{ "ConnectionStrings": { "Default": "Server=sql-prod-02.corp.example;Database=Shop;Integrated Security=true" } }\n',
  'src/Shop.Api/Properties/launchSettings.json': [
    '{',
    '  "$schema": "https://json.schemastore.org/launchsettings.json",',
    '  "profiles": {',
    '    "https": {',
    '      "commandName": "Project",',
    '      "launchUrl": "swagger",',
    '      "applicationUrl": "https://localhost:7001;http://localhost:5001",',
    '      "environmentVariables": { "ASPNETCORE_ENVIRONMENT": "Development" }',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n'),
};

/** Counted targets of the fixture that are not local, by class. */
const EXPECTED = {
  notLocal: ['10.0.0.5', 'api.payments.example.net', 'audit.corp.example:8080', 'cache01:6379', 'staging.shop.example.net'],
  unknown: ['${API_BASE_URL}', '${SMTP_HOST}'],
  notCounted: ['10.20.30.40/Shop', 'pg.prod.example.net:5432/shop', 'shop-prod.database.windows.net:1433/Shop', 'sql-prod-02.corp.example/Shop'],
};

/** Build the fixture repo "shop" in a temp folder: makeShop(extraFiles?) -> the repo object of makeRepo. */
function makeShop(extraFiles) {
  return makeRepo({ files: Object.assign({}, FILES, extraFiles) });
}

/** Write the .NET user secrets file of the fixture under a fake home folder. */
function writeUserSecrets(home) {
  const dir = path.join(home, '.microsoft', 'usersecrets', SECRETS_ID);
  fs.mkdirSync(dir, { recursive: true });
  const value = `Server=vault-sql.corp.example,1433;Database=Vault;User ID=vaultuser;Password=${VAULT_PW}`;
  fs.writeFileSync(path.join(dir, 'secrets.json'), JSON.stringify({ 'ConnectionStrings:Vault': value }) + '\n');
  return path.join(dir, 'secrets.json');
}

module.exports = { makeShop, writeUserSecrets, FILES, EXPECTED, SECRETS, SECRETS_ID };
