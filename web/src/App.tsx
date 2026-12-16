import { useEffect } from "react";
import { useConvexAuth } from "convex/react";
import { GOOGLE_PENDING, Login } from "./Login";
import { StatusPage } from "./Status";

export default function App() {
  const { isAuthenticated, isLoading } = useConvexAuth();
  // Вхід відбувся: позначка «чекаємо на Google» більше не потрібна (див. Login).
  useEffect(() => {
    if (isAuthenticated) sessionStorage.removeItem(GOOGLE_PENDING);
  }, [isAuthenticated]);
  if (isLoading) {
    return (
      <main className="app">
        <p className="loading" aria-label="Завантаження">
          <i />
          <i />
          <i />
        </p>
      </main>
    );
  }
  return isAuthenticated ? <StatusPage /> : <Login />;
}
