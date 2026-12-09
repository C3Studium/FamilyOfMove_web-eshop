module.exports = {
  extends: ["next", "next/core-web-vitals"],
  /* Testy e-mailů jsou jestové (swc), mimo kontrolu typů i lint aplikace. */
  ignorePatterns: ["src/lib/email/__tests__/**"],
  overrides: [
    {
      /*
       * E-mailové šablony (přešly z backendu 5. 12. 2026): výchozí export je
       * náhled s ukázkovými daty (`export default () => <Šablona …/>`) a text
       * e-mailu smí obsahovat apostrofy — React je escapuje sám.
       */
      files: ["src/lib/email/**/*.ts", "src/lib/email/**/*.tsx"],
      rules: {
        "react/display-name": "off",
        "react/no-unescaped-entities": "off",
        "import/no-anonymous-default-export": "off",
        // V e-mailu je <img> správně — next/image tam nefunguje.
        "@next/next/no-img-element": "off",
      },
    },
  ],
}
