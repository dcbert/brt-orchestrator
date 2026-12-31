import { createContext, useContext } from "react";
import type { SessionInfo } from "@brt/protocol";

interface Auth {
  // false: the server runs without login, so there is nothing to log out of.
  required: boolean;
  // Absent: the shared login, no login, or an older server.
  user?: SessionInfo["user"];
  // The person logged in on this page, so the focus was in the form that is gone.
  loggedInHere?: boolean;
  logout: () => Promise<void>;
}

export const AuthContext = createContext<Auth>({ required: false, logout: async () => undefined });

export const useAuth = () => useContext(AuthContext);
