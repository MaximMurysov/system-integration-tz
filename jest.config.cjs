const transform = {
  '^.+\\.ts$': ['ts-jest', { tsconfig: '<rootDir>/tests/tsconfig.json' }],
};

module.exports = {
  projects: ['unit', 'integration'].map((displayName) => ({
    displayName,
    rootDir: __dirname,
    testEnvironment: 'node',
    testMatch: [`<rootDir>/tests/${displayName}/**/*.test.ts`],
    transform,
  })),
};
