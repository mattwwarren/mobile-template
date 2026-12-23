module.exports = {
  preset: 'jest-expo',
  // Skip templatized copies of the repo (scripts/templatize.sh output and cw
  // worker scratch); their tests resolve paths relative to the copy.
  testPathIgnorePatterns: ['/node_modules/', '<rootDir>/.cw/', '<rootDir>/.templatized/'],
  modulePathIgnorePatterns: ['<rootDir>/.cw/', '<rootDir>/.templatized/'],
  transformIgnorePatterns: [
    'node_modules/(?!((jest-)?react-native|@react-native(-community)?)|expo(nent)?|@expo(nent)?/.*|@expo-google-fonts/.*|react-navigation|@react-navigation/.*|@sentry/react-native|native-base|react-native-svg|@faker-js/faker|standard-navigation)',
  ],
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/src/$1',
  },
  collectCoverageFrom: ['src/**/*.{ts,tsx}', '!src/**/*.d.ts', '!src/api/generated/**'],
  coverageThreshold: {
    global: {
      statements: 70,
      branches: 63,
      functions: 63,
      lines: 72,
    },
  },
}
