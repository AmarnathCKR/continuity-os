"use client";

import { RequireSession } from "../client/session.tsx";
import { HomeView } from "../views/home.tsx";

export default function Home() {
  return (
    <RequireSession>
      <HomeView />
    </RequireSession>
  );
}
