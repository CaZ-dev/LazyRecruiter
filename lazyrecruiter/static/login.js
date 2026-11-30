const form = document.getElementById("form");
const err = document.getElementById("error");
const btn = document.getElementById("submit");

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  err.textContent = "";
  btn.disabled = true;
  try {
    const r = await fetch("/api/login", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: form.username.value,
        password: form.password.value,
        code: form.code.value,
      }),
    });
    if (r.ok) { location.href = "/"; return; }
    const data = await r.json().catch(() => ({}));
    err.textContent = data.error || "Sign-in failed.";
    form.code.value = "";
  } catch {
    err.textContent = "Network error. Try again.";
  } finally {
    btn.disabled = false;
  }
});
