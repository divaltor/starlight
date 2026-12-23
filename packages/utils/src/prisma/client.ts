import type { Expression, ScopeField } from "@prisma/orm-family-sql/relational-core/expression";
import postgres from "@prisma/orm-postgres/runtime";
import type { Scalars } from "@prisma/orm-postgres/components/runtime";
import { contractFromJson } from "@prisma/orm-postgres/static";
import type { Contract, Models } from "./contract";
import contractJson from "./contract.json" with { type: "json" };

export { all, and, not, or } from "@prisma/orm-postgres/orm-client";

export { param } from "@prisma/orm-postgres/runtime";

const contract = contractFromJson<Contract>(contractJson);

export const createDatabaseClient = (url: string | undefined) => postgres({ contract, url });

export type DatabaseClient = ReturnType<typeof createDatabaseClient>;

export type DatabaseTransaction = Parameters<Parameters<DatabaseClient["transaction"]>[0]>[0];

export type SqlFragment = Expression<ScopeField>;

export type Chat = Scalars<Models.public_Chat>;

export type ChatMember = Scalars<Models.public_ChatMember>;

export type MemoryNamespaceKind = Scalars<Models.public_MemoryNamespace>["kind"];

export type Photo = Scalars<Models.public_Photo>;

export type Tweet = Scalars<Models.public_Tweet>;

export type User = Scalars<Models.public_User>;

export type Video = Scalars<Models.public_Video>;
