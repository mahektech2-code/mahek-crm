import { registerRootComponent } from "expo";
import App from "./App";
/* Before any screen: what is saved to the phone, and what runs with the app put away. */
import "./src/db/keeping";
import "./src/native/background";

registerRootComponent(App);
