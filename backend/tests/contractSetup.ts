// G-5: after every test, check that each response it received matches docs/openapi.yaml.
import { afterEach } from 'vitest';
import { drainContractProblems } from './contract.js';

afterEach(() => {
  const problems = drainContractProblems();
  if (problems.length) throw new Error(`Responses do not match docs/openapi.yaml:\n- ${problems.join('\n- ')}`);
});
