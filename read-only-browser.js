export function isObservation(method, pathname) {
  if (!["GET", "HEAD", "OPTIONS"].includes(method)) return false;
  try {
    const path = decodeURIComponent(pathname);
    const cartMutation = /\/cart\/(?:add|update|change|clear)(?:[/.]|$)/i;
    const purchaseLink = /\/buy\/|\/cart\/\d+:/i;
    const checkout = /\/checkouts?(?:[/.]|$)/i;
    return (
      !cartMutation.test(path) &&
      !purchaseLink.test(path) &&
      !checkout.test(path)
    );
  } catch {
    return false;
  }
}

export default async ({ page }) => {
  await page.route("**/*", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (!isObservation(request.method(), pathname)) {
      await route.abort();
      return;
    }
    await route.fallback();
  });
  await page.routeWebSocket("**/*", (socket) => socket.close());
};
