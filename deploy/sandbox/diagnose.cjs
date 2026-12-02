// Starts the API once and says why it cannot, if it cannot (the server's own log
// leaves the reason out on purpose). Used by deploy/sandbox/local-test.sh.
require('reflect-metadata');
const { NestFactory } = require('@nestjs/core');
const { AppModule } = require('../../dist/src/app.module');

NestFactory.create(AppModule, { logger: false })
  .then((app) => app.init())
  .then(
    () => {
      console.log('The API starts fine.');
      process.exit(0);
    },
    (error) => {
      console.log(
        'The API could not start:',
        String((error && error.message) || error).slice(0, 600),
      );
      process.exit(1);
    },
  );
