import { config } from "zod";

// The content security policy of the server allows no code from text. zod tries that when a schema is made, so this
// module comes before every schema.
config({ jitless: true });
