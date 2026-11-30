export function assertDriver(driver) {
  for (const method of ["open", "prompt", "interrupt", "close"]) {
    if (typeof driver?.[method] !== "function") throw new TypeError(`driver is missing ${method}()`);
  }
  if (!driver.id || typeof driver.id !== "string") throw new TypeError("driver id is required");
  return driver;
}

export function createDriverSession(driver, options) {
  return driver.open(options);
}

export const DriverCapabilities = Object.freeze({
  systemPrompt: false,
  steer: false,
  interrupt: true,
  compact: false,
});
