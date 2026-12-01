// node-postgres's own reading of a connection string, with PGUSER,
// PGDATABASE and its defaults, which @types/pg does not declare. pg's
// package exports it as `pg/lib/connection-parameters.js`.
declare module "pg/lib/connection-parameters.js" {
  export default class ConnectionParameters {
    constructor(config: string | object);
    readonly user: string | undefined;
    readonly database: string | undefined;
    readonly host: string | undefined;
    readonly port: number;
    readonly ssl: boolean | object | string | undefined;
    readonly sslnegotiation: string | undefined;
    readonly application_name: string | undefined;
    readonly fallback_application_name: string | undefined;
  }
}
