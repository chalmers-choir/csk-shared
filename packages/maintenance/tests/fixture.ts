import { maintenance, targetLabel } from "../src/index";

const target = targetLabel(
  process.env.TEST_ORIGIN ?? "http://localhost",
  [],
  "stage.example.org",
);
process.exitCode = await maintenance("Example", target, [
  {
    group: "Data",
    id: "change",
    label: "Change",
    argument: {
      name: "ID",
      message: "Record",
      validate: (value) => (value === "42" ? undefined : "Invalid ID"),
    },
    effect: "write",
    change: "Apply change",
    run(value) {
      console.log("Applied", value);
      return 7;
    },
  },
  {
    group: "Data",
    id: "fail",
    label: "Check",
    effect: "read",
    run() {
      throw new Error("private details");
    },
  },
]);
