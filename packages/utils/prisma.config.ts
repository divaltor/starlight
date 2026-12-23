import dotenv from "dotenv";
import { defineConfig, postgres17, postgresDriver, prisma7Schema } from "@prisma/orm-postgres/config";
import { definePrismaConfig } from "prisma/config";

dotenv.config({
  path: [".env", "../../apps/server/.env", "../../apps/starlight/.env"],
  quiet: true,
});

export default definePrismaConfig({
  orm: defineConfig({
    contract: prisma7Schema("prisma/schema.prisma", { requiredCapabilities: [...postgres17, ...postgresDriver] }),
    output: "src/prisma",
    migrations: { dir: "prisma/migrations" },
    db: { connection: process.env.DATABASE_URL },
  }),
});
