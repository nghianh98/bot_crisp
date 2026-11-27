// Kiểm tra tĩnh (npm run lint): ít luật, chỉ bắt lỗi thật như gõ sai tên biến, import thừa, biến che biến.
import react from "eslint-plugin-react";
import globals from "globals";

const rules = {
  "no-undef": "error",
  // Bỏ qua: tham số hàm, biến bắt đầu bằng "_", và biến tách ra chỉ để loại khỏi phần còn lại ({ a, ...rest })
  "no-unused-vars": ["error", { args: "none", caughtErrors: "none", varsIgnorePattern: "^_", ignoreRestSiblings: true }],
  "no-shadow": "error",
};

export default [
  { ignores: ["build/", "dist/", "node_modules/", ".wrangler/"] },
  // Worker (src/) chạy trên Cloudflare; test chạy bằng Node
  { files: ["src/**/*.js"], languageOptions: { globals: { ...globals.serviceworker, HTMLRewriter: "readonly" } }, rules },
  { files: ["test/**/*.mjs", "*.mjs"], languageOptions: { globals: { ...globals.node, ...globals.serviceworker } }, rules },
  // Giao diện admin (React, chạy trên trình duyệt)
  {
    files: ["admin-ui/src/**/*.{js,jsx}"],
    plugins: { react },
    languageOptions: { globals: globals.browser, parserOptions: { ecmaFeatures: { jsx: true } } },
    rules: { ...rules, "react/jsx-uses-vars": "error", "react/jsx-no-undef": "error" },
  },
];
