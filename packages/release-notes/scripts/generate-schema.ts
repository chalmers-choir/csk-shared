import { z } from "zod";
import { announcement } from "../src/schema";

await Bun.write(
  import.meta.dir + "/../schema.json",
  JSON.stringify(z.toJSONSchema(announcement), null, 2) + "\n",
);
