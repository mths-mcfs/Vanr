import { memorySearch } from "@vanr/core/search";
import { searchContract } from "./search-contract";

searchContract("memory", (world) => memorySearch(world));
