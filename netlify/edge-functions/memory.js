import handler from "../../api/memory.js";
import { adapt } from "../lib/adapter.js";

export default adapt(handler);
export const config = { path: "/api/memory" };
