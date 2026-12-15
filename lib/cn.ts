import { createCn } from "cn/engine";
import tables from "./cn-tables";

// Project-fitted Tailwind merge tables (`npx cn build`): the same conflict
// semantics as the full tables, subset to the class groups this app actually
// uses. Keep it in sync with `lib/cn-tables.ts` when class usage changes.
export const cn = createCn(tables);
