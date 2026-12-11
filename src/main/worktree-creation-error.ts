/** The checkout may exist although creation reported an error. */
export class UncertainEffect extends Error {
  constructor(readonly reason?: "no-commits") {
    super();
  }
}
