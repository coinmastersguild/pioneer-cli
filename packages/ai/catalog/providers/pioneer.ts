import { PIONEER_MODEL } from "../../src/providers/pioneer.ts";
import { defineProvider } from "../define.ts";

// Pioneer's Alpha models are discovered at runtime; the catalog ships only Pioneer Auto.
export default defineProvider({
	id: "pioneer",
	models: () => [{ ...PIONEER_MODEL, compat: { ...PIONEER_MODEL.compat } }],
});
