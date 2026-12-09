declare global {
  interface Window {
    /**
     * Od Lenisu 1.3 registr featur knihovny (prostý objekt bez metod) — NE instance.
     * Instanci hledej přes `getLenis()` (`lib/helpers/lenis`), sedí na `window.lenisInstance`.
     */
    lenis?: unknown;
  }
}

// Extend the Window interface to include Packeta
declare global {
  interface Window {
    Packeta?: any;
  }
}

export {};
