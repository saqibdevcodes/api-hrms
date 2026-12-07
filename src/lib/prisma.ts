import "dotenv/config";
import { PrismaMariaDb } from "@prisma/adapter-mariadb";
import { PrismaClient } from "@prisma/client";

const isLocalHost =
  process.env.DATABASE_HOST === "127.0.0.1" ||
  process.env.DATABASE_HOST === "localhost";

const adapter = new PrismaMariaDb({
  host: process.env.DATABASE_HOST,
  user: process.env.DATABASE_USER,
  password: process.env.DATABASE_PASSWORD,
  database: process.env.DATABASE_NAME,
  connectionLimit: 20,
  ...(isLocalHost ? { allowPublicKeyRetrieval: true } : {}),
});
const prisma = new PrismaClient({ adapter });

export { prisma };
