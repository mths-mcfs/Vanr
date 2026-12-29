import { searchContract } from "../../engine/src/search-contract";
import { memorySearch } from "./search";

searchContract("memory", (world) => memorySearch(world));
