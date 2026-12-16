import { convexAuth } from "@convex-dev/auth/server";
import { Password } from "@convex-dev/auth/providers/Password";
import Google from "@auth/core/providers/google";
import { ConvexError } from "convex/values";
import { emailAllowed, googleProfile } from "./lib/logic";

/**
 * Вхід за поштою й паролем. Сайт приватний, тому реєстрація закрита за замовчуванням:
 * створити обліковий запис можна лише для пошти з переліку у змінній середовища
 * ALLOWED_EMAILS (через кому). Порожня або відсутня змінна — реєстрація неможлива взагалі.
 *
 * Порядок для власника: задати ALLOWED_EMAILS, одразу зареєструватися, видалити змінну.
 * Після цього новий обліковий запис не створить ніхто, а вхід працює далі.
 *
 * Вхід через Google (з 15.12.2026) — основний: пароль вводити й зберігати не треба. Пускає лише
 * пошту з переліку у змінній GOOGLE_ALLOWED_EMAILS (через кому); ця змінна постійна, на відміну від
 * ALLOWED_EMAILS. Без неї через Google не увійде ніхто. Ключі клієнта Google — у змінних
 * AUTH_GOOGLE_ID і AUTH_GOOGLE_SECRET (їх бібліотека читає сама). Якщо пошту з переліку прибрати,
 * нові входи через Google для неї закриються, а вже відкритий вхід діятиме до кінця свого терміну.
 *
 * Перевірки виконуються НА СЕРВЕРІ: форма в браузері нічого не вирішує.
 * Усі п'ять функцій мають бути реекспортовані звідси, інакше не потраплять у деплоймент.
 */
function validatePassword(password: string) {
  const p = String(password ?? "");
  if (p.trim().length < 12) throw new ConvexError("Пароль має бути не коротшим за 12 символів");
  if (p.length > 128) throw new ConvexError("Пароль задовгий (максимум 128 символів)");
}

/**
 * Скільки діє вхід. Бібліотека за замовчуванням дає 30 днів на обидва терміни, тож пароль
 * доводилося вводити щомісяця на кожному пристрої. Сайт показує лише стан світла й температуру,
 * тому вхід діє рік, а пристрій, з якого не заходили 90 днів, виходить сам.
 */
const DAY_MS = 24 * 60 * 60 * 1000;
const SESSION_TOTAL_MS = 365 * DAY_MS;
const SESSION_INACTIVE_MS = 90 * DAY_MS;

export const { auth, signIn, signOut, store, isAuthenticated } = convexAuth({
  session: { totalDurationMs: SESSION_TOTAL_MS, inactiveDurationMs: SESSION_INACTIVE_MS },
  providers: [
    Google({
      profile(g) {
        const profile = googleProfile(g, process.env.GOOGLE_ALLOWED_EMAILS);
        if (profile === null) throw new ConvexError("Вхід через Google закрито для цієї пошти");
        return profile;
      },
    }),
    Password({
      validatePasswordRequirements: validatePassword,
      profile(params) {
        const email = String(params.email ?? "").trim().toLowerCase();
        if (params.flow === "signUp" && !emailAllowed(email, process.env.ALLOWED_EMAILS)) {
          throw new ConvexError("Реєстрацію закрито");
        }
        return { email };
      },
    }),
  ],
});
