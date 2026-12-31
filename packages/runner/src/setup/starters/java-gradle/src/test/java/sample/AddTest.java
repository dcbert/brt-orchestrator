package sample;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;

class AddTest {
    @Test
    void adds() {
        assertEquals(3, Add.add(1, 2));
    }
}
