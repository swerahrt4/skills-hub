module.exports = {
  apps: [
    {
      name: "skills-hub",
      script: "src/server.js",
      cwd: __dirname,
      env: { PORT: "3210", HOST: "0.0.0.0", NODE_NO_WARNINGS: "1" },
    },
  ],
};
