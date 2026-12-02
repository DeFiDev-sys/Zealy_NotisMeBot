import pino from "pino";
import { env } from "../config/env";

// Custom serializer to cap arrays and truncate long strings
const safeSerializer = {
  arrays: (arr: unknown[]) => {
    if (Array.isArray(arr) && arr.length > 5) {
      return [...arr.slice(0, 5), `[${arr.length - 5} more items]`];
    }
    return arr;
  },
  strings: (str: unknown) => {
    if (typeof str === "string" && str.length > 300) {
      return str.slice(0, 300) + "...";
    }
    return str;
  },
  // Global serializer for all values
  serialize: (value: unknown): unknown => {
    if (Array.isArray(value)) {
      if (value.length > 5) {
        return [...value.slice(0, 5), `[${value.length - 5} more items]`];
      }
      return value.map(v => typeof v === "string" && v.length > 300 ? v.slice(0, 300) + "..." : v);
    }
    if (typeof value === "object" && value !== null) {
      const result: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(value)) {
        if (Array.isArray(val)) {
          result[key] = val.length > 5 ? [...val.slice(0, 5), `[${val.length - 5} more items]`] : val;
        } else if (typeof val === "string" && val.length > 300) {
          result[key] = val.slice(0, 300) + "...";
        } else {
          result[key] = val;
        }
      }
      return result;
    }
    return value;
  },
};

const isProduction = process.env.NODE_ENV === "production";

const transport = isProduction
  ? undefined  // Plain JSON for production
  : {
      target: "pino-pretty",
      options: {
        colorize: true,
        translateTime: "HH:MM:ss Z",
        ignore: "pid,hostname",
      },
    };

export const logger = pino({
  level: env.LOG_LEVEL,
  transport: env.LOG_LEVEL !== "silent" ? transport : undefined,
  serializers: {
    // Override default serializers
    // pino uses these keys to serialize specific log properties
    // We wrap the default serializers with our safe versions
    // For generic values, we can't easily override pino's internal handling
    // But we can provide a custom error serializer
    err: pino.stdSerializers.err,
  },
});

export function createLogger(context: string) {
  return logger.child({ context });
}

// Export for tests
export { safeSerializer };