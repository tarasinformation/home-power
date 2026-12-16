import { useEffect, useState, type FormEvent } from "react";
import { useAuthActions } from "@convex-dev/auth/react";
import { Bolt, GoogleG } from "./Icons";

/**
 * Позначка «пішли на сторінку Google». Якщо після повернення сторінка входу відкрилась знову,
 * вхід не відбувся: сервер причину не передає, тож показуємо загальне пояснення.
 * Після вдалого входу позначку прибирає App.
 */
export const GOOGLE_PENDING = "google-sign-in";

export function Login() {
  const { signIn } = useAuthActions();
  const [mode, setMode] = useState<"signIn" | "signUp">("signIn");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(() =>
    sessionStorage.getItem(GOOGLE_PENDING) ? "Увійти через Google не вдалося. Можливо, цій пошті доступ не надано." : null,
  );
  useEffect(() => sessionStorage.removeItem(GOOGLE_PENDING), []);

  async function onGoogle() {
    setBusy(true);
    setError(null);
    sessionStorage.setItem(GOOGLE_PENDING, "1");
    try {
      // Сторінка переходить на accounts.google.com і повертається вже з кодом входу.
      await signIn("google");
    } catch {
      sessionStorage.removeItem(GOOGLE_PENDING);
      setError("Вхід через Google зараз недоступний.");
      setBusy(false);
    }
  }

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const email = String(form.get("email") ?? "").trim();
    const password = String(form.get("password") ?? "");
    if (mode === "signUp" && password.trim().length < 12) {
      setError("Пароль має бути не коротшим за 12 символів.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await signIn("password", { email, password, flow: mode });
    } catch {
      // Причину сервер стороннім не пояснює, тож і тут без подробиць.
      setError(
        mode === "signIn"
          ? "Невірна пошта або пароль."
          : "Реєстрацію закрито.",
      );
      setBusy(false);
    }
  }

  return (
    <main className="app login">
      <section className="card login-card">
      <span className="hero-icon login-icon" aria-hidden="true">
        <Bolt size={30} />
      </span>
      <h1 className="login-title">Світло вдома</h1>
      <button type="button" className="google" onClick={onGoogle} disabled={busy}>
        <GoogleG size={20} />
        Увійти через Google
      </button>
      <p className="or" aria-hidden="true">
        або
      </p>
      <form onSubmit={onSubmit}>
        <label>
          Пошта
          <input type="email" name="email" autoComplete="username" inputMode="email" autoCapitalize="none" required />
        </label>
        <label>
          Пароль
          <input
            type="password"
            name="password"
            autoComplete={mode === "signUp" ? "new-password" : "current-password"}
            required
          />
        </label>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <button type="submit" disabled={busy}>
          {busy ? "Зачекайте…" : mode === "signIn" ? "Увійти" : "Створити обліковий запис"}
        </button>
      </form>
      <p className="muted">
        <button
          type="button"
          className="link"
          onClick={() => {
            setMode(mode === "signIn" ? "signUp" : "signIn");
            setError(null);
          }}
        >
          {mode === "signIn" ? "Створити обліковий запис" : "Увійти"}
        </button>
      </p>
      </section>
    </main>
  );
}
